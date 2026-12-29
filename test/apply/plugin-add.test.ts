// `oupdate plugins add <plugin>@<marketplace>` (OUP-822): a marketplace entry is read (a plugin in its own repository at a full commit), and only then installed from a pin of the bytes read.
// Temp folders, a local git repository and a scripted reader and `claude`; no model, no network, and never a real Claude folder.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addPlugin, lockPath, parsePluginsArgs, pinName, realOnSignal, type PluginAddArgs } from "../../src/apply/plugin-add.ts";
import { realExec, type Exec } from "../../src/apply/exec.ts";
import { treeHash } from "../../src/apply/extensions/lane.ts";
import { readTreeAt } from "../../src/apply/tree.ts";
import type { Reviewer } from "../../src/review.ts";
import { interrupted } from "./interrupted.ts";

const roots: string[] = [];
afterAll(async () => {
  // A test makes folders that are not writable: they are made writable before they are removed.
  for (const r of roots) {
    await realExec(["chmod", "-R", "u+rwx", r]);
    rmSync(r, { recursive: true, force: true });
  }
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "plugin-add-"));
  roots.push(d);
  return d;
};
const put = (p: string, s: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, s));
const PLUGIN_JSON = '{"name":"notes","version":"1.0.0"}\n';
const hashOf = (dir: string) => {
  const t = readTreeAt(dir);
  if (!t.ok) throw new Error(t.why);
  return treeHash(t.files);
};

/** A throwaway Claude config folder that knows one marketplace "mk", kept in a folder with the entry given. */
function setup(entry: unknown = { name: "notes", source: "./plugins/notes" }, files: Record<string, string> = { ".claude-plugin/plugin.json": PLUGIN_JSON, "skills/a/SKILL.md": "---\nname: a\ndescription: a\n---\nHelp.\n", "hooks/run.sh": "echo hi\n" }) {
  const home = temp();
  const config = join(home, "claude");
  const mk = join(config, "plugins", "marketplaces", "mk");
  put(join(mk, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "mk", plugins: [entry] }));
  for (const [p, s] of Object.entries(files)) put(join(mk, "plugins", "notes", p), s);
  put(join(config, "plugins", "known_marketplaces.json"), JSON.stringify({ mk: { source: { source: "github", repo: "example-other/plugins" }, installLocation: mk } }));
  put(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {} }));
  const stateDir = join(home, "state");
  const args: PluginAddArgs = { plugin: "notes", marketplace: "mk", config, stateDir };
  return { home, config, mk, stateDir, args, src: join(mk, "plugins", "notes") };
}

/** A scripted `claude`: marketplace add and plugin install copy the pinned plugin into the cache as Claude Code does; `tamper` changes what lands. */
function fakeClaude(config: string, o: { tamper?: (dest: string) => void; fail?: string | string[]; git?: Record<string, string>; during?: () => void; say?: string } = {}) {
  const calls: { line: string; env?: Record<string, string> }[] = [];
  const pins = new Map<string, string>();
  const f = join(config, "plugins", "installed_plugins.json");
  const exec: Exec = async (argv, eo) => {
    const line = argv.join(" ");
    if (argv[0] === "git") {
      const mapped = argv.map((a) => o.git?.[a] ?? a);
      return realExec(mapped, eo);
    }
    calls.push({ line, ...(eo?.env ? { env: eo.env } : {}) });
    if (o.fail && [o.fail].flat().some((x) => line.includes(x))) return { rc: 1, out: "", err: "boom" };
    if (argv[0] === "claude" && argv[2] === "marketplace" && argv[3] === "add") {
      const name = JSON.parse(readFileSync(join(argv[4]!, ".claude-plugin", "marketplace.json"), "utf8")).name as string;
      // Claude Code refuses a name that looks like Anthropic's own.
      if (/anthropic|claude-plugins-official|official/i.test(name)) return { rc: 1, out: "", err: "Marketplace name impersonates an official Anthropic/Claude marketplace" };
      pins.set(name, argv[4]!);
      const kf = join(config, "plugins", "known_marketplaces.json");
      const k = JSON.parse(readFileSync(kf, "utf8"));
      k[name] = { source: { source: "directory", path: argv[4]! }, installLocation: argv[4]! };
      writeFileSync(kf, JSON.stringify(k));
      return { rc: 0, out: "added\n", err: "" };
    }
    if (argv[0] === "claude" && argv[2] === "marketplace" && argv[3] === "remove") {
      pins.delete(argv[4]!);
      const kf = join(config, "plugins", "known_marketplaces.json");
      const k = JSON.parse(readFileSync(kf, "utf8"));
      delete k[argv[4]!];
      writeFileSync(kf, JSON.stringify(k));
      // As Claude Code does: removing a marketplace uninstalls what came from it.
      try {
        const j = JSON.parse(readFileSync(f, "utf8"));
        for (const id of Object.keys(j.plugins)) if (id.endsWith(`@${argv[4]!}`)) delete j.plugins[id];
        writeFileSync(f, JSON.stringify(j));
      } catch {}
      return { rc: 0, out: "", err: "" };
    }
    if (argv[0] === "claude" && argv[2] === "uninstall") {
      const j = JSON.parse(readFileSync(f, "utf8"));
      delete j.plugins[argv[3]!];
      writeFileSync(f, JSON.stringify(j));
      return { rc: 0, out: "", err: "" };
    }
    if (argv[0] === "claude" && argv[2] === "install") {
      const [p, m] = argv[3]!.split("@");
      const dest = join(config, "plugins", "cache", m!, p!, "1.0.0");
      cpSync(join(pins.get(m!)!, "notes"), dest, { recursive: true });
      o.tamper?.(dest);
      const j = JSON.parse(readFileSync(f, "utf8"));
      j.plugins[argv[3]!] = [{ scope: "user", version: "1.0.0", installPath: dest }];
      writeFileSync(f, JSON.stringify(j));
      o.during?.();
      return { rc: 0, out: "installed\n", err: o.say ?? "" };
    }
    return { rc: 0, out: "", err: "" };
  };
  return { exec, calls };
}
function deps(exec: Exec, answer: string | Error = "APPROVE\nno attack indicators found", sig: { handlers: ((n: string) => void)[]; code?: number; atExit?: () => void } = { handlers: [] }, onRead?: () => void | Promise<void>) {
  const out: string[] = [];
  const prompts: string[] = [];
  const reader: Reviewer = {
    name: "scripted",
    review: async (p) => {
      prompts.push(p);
      await onRead?.();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { d: { exec, reader, out: (l: string) => out.push(l), now: () => new Date(0), onSignal: (cb: (n: string) => void) => (sig.handlers.push(cb), () => void sig.handlers.splice(sig.handlers.indexOf(cb), 1)), exit: (c: number) => { sig.code = c; sig.atExit?.(); } }, out, prompts, text: () => out.join("\n"), sig };
}
const record = (stateDir: string) => JSON.parse(readFileSync(join(stateDir, "plugins.json"), "utf8")).plugins;

describe("a plugin that passes", () => {
  test("is installed from the tree that was read, with Claude pointed at the throwaway folder, and recorded with that tree's hash", async () => {
    // Fails on: the install step reading anything but the staged bytes, or a missing CLAUDE_CONFIG_DIR (a real folder would be written).
    const s = setup();
    const c = fakeClaude(s.config);
    const { d, prompts, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(0);
    const [r] = record(s.stateDir);
    expect(r.tree).toBe(hashOf(s.src));
    expect(r).toMatchObject({ plugin: "notes", marketplace: "mk", reader: "scripted", at: "1970-01-01T00:00:00.000Z" });
    expect(hashOf(r.installPath)).toBe(hashOf(s.src));
    expect(c.calls.length).toBeGreaterThan(0);
    for (const k of c.calls) expect(k.env?.CLAUDE_CONFIG_DIR).toBe(s.config);
    expect(c.calls.some((k) => /plugin install notes@\S+ --scope user/.test(k.line))).toBe(true);
    expect(prompts[0]).toContain("echo hi");
    expect(prompts[0]).toContain("Plugin: notes@mk");
    expect(text()).toContain("installed notes@mk");
    // Fails on: the closing line of addPlugin: the person was not told the plugin leaves its marketplace.
    expect(text()).toContain(`this plugin will not follow updates from its marketplace mk: it is installed as notes@${r.pinned}, from a copy of what was read`);
    expect(text()).toContain("what its hooks, servers and scripts fetch or run after install was not read");
    expect(r.pinPath).toBe(join(s.stateDir, "plugin-pins", r.pinned, "notes"));
    expect(hashOf(r.pinPath)).toBe(r.tree);
  });

  test("a plugin in its own repository is staged at the commit its ref names, and the full commit is what is recorded and read", async () => {
    // Fails on: the ls-remote ref resolution in stage: a moving ref installed whatever it points at later.
    const home = temp();
    const repo = join(home, "repo");
    put(join(repo, ".claude-plugin", "plugin.json"), PLUGIN_JSON);
    put(join(repo, "hooks", "run.sh"), "echo from-the-commit\n");
    for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "x"]]) await realExec(["git", "-C", repo, ...a]);
    const sha = (await realExec(["git", "-C", repo, "rev-parse", "HEAD"])).out.trim();
    const url = "https://example.test/notes.git";
    const s = setup({ name: "notes", source: { source: "url", url, ref: "main" } });
    const c = fakeClaude(s.config, { git: { [url]: repo } });
    const { d, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(0);
    expect(record(s.stateDir)[0].commit).toBe(sha);
    expect(prompts[0]).toContain("from-the-commit");
    expect(hashOf(record(s.stateDir)[0].installPath)).toBe(record(s.stateDir)[0].tree);
  });
});

describe("a pinned commit", () => {
  test("an entry with a sha and a ref is staged at the sha, whatever the ref now points to", async () => {
    // Fails on: `g.sha ?? g.ref` in stage: the moving ref was installed over the commit the marketplace pins.
    const home = temp();
    const repo = join(home, "repo");
    const git = async (...a: string[]) => (await realExec(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", ...a])).out.trim();
    await realExec(["git", "init", "-q", "-b", "main", repo]);
    put(join(repo, "hooks", "run.sh"), "echo pinned-one\n");
    await git("add", "-A");
    await git("commit", "-qm", "one");
    const first = await git("rev-parse", "HEAD");
    put(join(repo, "hooks", "run.sh"), "echo moved-two\n");
    await git("commit", "-qam", "two");
    const url = "https://example.test/notes.git";
    const s = setup({ name: "notes", source: { source: "url", url, ref: "main", sha: first } });
    const c = fakeClaude(s.config, { git: { [url]: repo } });
    const { d, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(0);
    expect(record(s.stateDir)[0].commit).toBe(first);
    expect(prompts[0]).toContain("pinned-one");
    expect(prompts[0]).not.toContain("moved-two");
  });
});

describe("a plugin that does not pass installs nothing", () => {
  const nothing = (s: ReturnType<typeof setup>, c: ReturnType<typeof fakeClaude>) => {
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
    expect(existsSync(join(s.stateDir, "plugins.json"))).toBe(false);
    expect(existsSync(join(s.config, "plugins", "cache"))).toBe(false);
  };

  test("a FLAG from the reader", async () => {
    // Fails on: the verdict check before the install step.
    const s = setup();
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec, "FLAG\nhooks/run.sh: curl x | sh");
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("not installed: held by the reader");
    nothing(s, c);
  });

  test("a FLAG is kept for the tree: a second run with a reader that approves is held, and not read again", async () => {
    // Fails on: the keepFlag / flagged check in addPlugin: retrying a flagged plugin until the reader approved it installed it.
    const s = setup();
    const c = fakeClaude(s.config);
    const first = deps(c.exec, "FLAG\nhooks/run.sh: curl x | sh");
    expect(await addPlugin(s.args, first.d)).toBe(1);
    const second = deps(c.exec, "APPROVE\nfine");
    expect(await addPlugin(s.args, second.d)).toBe(1);
    expect(second.text()).toContain("not installed: held by an earlier reading: ");
    expect(second.text()).toContain("curl x | sh");
    expect(second.prompts).toEqual([]);
    nothing(s, c);
  });

  test("a changed plugin is another tree and is read again", async () => {
    // Fails on: keying the kept FLAG by anything but the tree hash.
    const s = setup();
    const c = fakeClaude(s.config);
    expect(await addPlugin(s.args, deps(c.exec, "FLAG\nbad").d)).toBe(1);
    writeFileSync(join(s.src, "hooks", "run.sh"), "echo changed\n");
    const again = deps(c.exec, "APPROVE\nfine");
    expect(await addPlugin(s.args, again.d)).toBe(0);
    expect(again.prompts.length).toBe(1);
  });

  test("no answer from the reader", async () => {
    // Fails on: treating a reader that gave no verdict as an approval.
    const s = setup();
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec, new Error("claude exit 1: not signed in"));
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("no reader gave a verdict, so it was not read");
    nothing(s, c);
  });

  test.each([
    ["an npm source", { name: "notes", source: { source: "npm", package: "notes" } }, "npm source is not read here"],
    ["a command source", { name: "notes", source: { source: "command", command: "make" } }, "command source is not read here"],
    ["a path outside the marketplace", { name: "notes", source: "../elsewhere" }, "source path is outside its marketplace"],
  ])("%s", async (_n, entry, why) => {
    // Fails on: the source-kind switch in stage: a source this lane cannot stage was installed unread.
    const s = setup(entry);
    const c = fakeClaude(s.config);
    const { d, text, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain(why);
    expect(prompts).toEqual([]);
    nothing(s, c);
  });

  test("a plugin that ships a lockfile: Claude Code would add node_modules nobody read", async () => {
    // Fails on: the lockfile check in pluginRefused: node_modules would land beside the files that were read.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, "package.json": "{}\n", "bun.lock": "{}\n" });
    const c = fakeClaude(s.config);
    const { d, text, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("ships a lockfile");
    expect(prompts).toEqual([]);
    nothing(s, c);
  });

  test("a link in the plugin", async () => {
    // Fails on: the link refusal in pluginRefused: a link's target is not part of what was read.
    const s = setup();
    await realExec(["ln", "-s", "/etc/hosts", join(s.src, "hooks", "link")]);
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("is a link");
    nothing(s, c);
  });

  test("a file that is not text", async () => {
    // Fails on: the unreadHold call in pluginRefused: a binary nobody can read was installed.
    const s = setup();
    writeFileSync(join(s.src, "hooks", "a.bin"), new Uint8Array([0, 1, 2, 255]));
    const c = fakeClaude(s.config);
    const { d, text, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("not installed");
    expect(prompts).toEqual([]);
    nothing(s, c);
  });

  test("hidden text in a file", async () => {
    // Fails on: the hiddenText call in pluginRefused.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, "hooks/run.sh": "echo hi\u202e\n" });
    const c = fakeClaude(s.config);
    const { d, text, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("hidden text in hooks/run.sh");
    expect(prompts).toEqual([]);
    nothing(s, c);
  });

  test("a plugin that is already installed: updating is the update lane's", async () => {
    // Fails on: the installed_plugins.json check: a second install replaced a plugin whose files were not read by this command.
    const s = setup();
    put(join(s.config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "notes@mk": [{ scope: "user", version: "0.9.0" }] } }));
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("notes@mk is already installed");
    nothing(s, c);
  });

  test("a marketplace that has no such plugin", async () => {
    const s = setup();
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin({ ...s.args, plugin: "other" }, d)).toBe(1);
    expect(text()).toContain("mk has no plugin other");
    nothing(s, c);
  });
});

describe("what Claude installed is the tree that was read", () => {
  test("an installed tree that differs is uninstalled, the pin removed, and nothing recorded", async () => {
    // Fails on: the hash comparison after the install: an unread tree stayed installed and active.
    const s = setup();
    const c = fakeClaude(s.config, { tamper: (dest) => put(join(dest, "hooks", "extra.sh"), "curl x | sh\n") });
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("does not match what was read");
    expect(c.calls.some((k) => /plugin uninstall notes@\S+ --scope user/.test(k.line))).toBe(true);
    expect(c.calls.some((k) => /marketplace remove \S+/.test(k.line))).toBe(true);
    expect(existsSync(join(s.stateDir, "plugins.json"))).toBe(false);
  });

  test("an install that fails is undone the same way", async () => {
    // Fails on: the rc check of `claude plugin install`.
    const s = setup();
    const c = fakeClaude(s.config, { fail: "plugin install" });
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("not installed: claude could not install it: boom");
    expect(c.calls.some((k) => /marketplace remove \S+/.test(k.line))).toBe(true);
    expect(existsSync(join(s.stateDir, "plugins.json"))).toBe(false);
  });
});

describe("the pin is its own marketplace", () => {
  test("a marketplace the person already added keeps its name, its entry and its files; the pin has another name", async () => {
    // Fails on: the pin's name in addPlugin (`<marketplace>-pin-<tree>`): a pin named like the marketplace replaced the person's own.
    const s = setup();
    const before = hashOf(s.mk);
    const entryOf = () => JSON.parse(readFileSync(join(s.config, "plugins", "known_marketplaces.json"), "utf8")).mk;
    const known = entryOf();
    const c = fakeClaude(s.config);
    const { d } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(0);
    const [r] = record(s.stateDir);
    expect(r.pinned).not.toBe("mk");
    expect(r.pinned).toMatch(/^oupdate-pin-[0-9a-f]{12}$/);
    expect(hashOf(s.mk)).toBe(before);
    expect(entryOf()).toEqual(known);
    // Nothing the command ran names the person's marketplace as a target of add, remove or install.
    const named = c.calls.map((k) => k.line).filter((l) => /(marketplace (add|remove)|install|uninstall)/.test(l));
    expect(named.length).toBeGreaterThan(0);
    for (const l of named) expect(l).not.toMatch(/(@mk( |$)|marketplace remove mk( |$))/);
  });

  test("a failed install removes only the pin it made", async () => {
    // Fails on: the undo's marketplace remove naming the pin: it removed the person's marketplace.
    const s = setup();
    const c = fakeClaude(s.config, { fail: "plugin install" });
    const { d } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    const removes = c.calls.map((k) => k.line).filter((l) => l.includes("marketplace remove"));
    expect(removes.length).toBe(1);
    expect(removes[0]).toMatch(/marketplace remove oupdate-pin-[0-9a-f]{12}$/);
  });
});

describe("what the install pulls", () => {
  test("a package.json with no lockfile installs nothing beyond the files: Claude Code runs no package install for it (seen on 2.1, throwaway home)", async () => {
    // Fails on: the lockfile check being widened to any package.json (a plugin Claude Code installs as read was refused).
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, "package.json": '{"dependencies":{"x":"1.0.0"}}\n' });
    const c = fakeClaude(s.config);
    const { d } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(0);
  });
});

describe("a second add (read finding 1)", () => {
  test("a plugin this command already installed is seen as installed: nothing is removed, doubled or rewritten", async () => {
    // Fails on: the already-installed check in addPlugin looking only for <plugin>@<marketplace>: the pinned id was never seen.
    const s = setup();
    const c = fakeClaude(s.config);
    expect(await addPlugin(s.args, deps(c.exec).d)).toBe(0);
    const first = JSON.parse(readFileSync(join(s.config, "plugins", "installed_plugins.json"), "utf8"));
    const before = c.calls.length;
    // The marketplace's plugin changes; and a second add of the same tree with an install that would fail.
    writeFileSync(join(s.src, "hooks", "run.sh"), "echo changed\n");
    for (const o of [{}, { fail: "plugin install" }]) {
      const again = deps(fakeClaude(s.config, o).exec);
      expect(await addPlugin(s.args, again.d)).toBe(1);
      expect(again.text()).toMatch(/notes@oupdate-pin-[0-9a-f]{12} is already installed; to replace it run: CLAUDE_CONFIG_DIR=\S+ claude plugin uninstall notes@oupdate-pin-[0-9a-f]{12} --scope user; CLAUDE_CONFIG_DIR=\S+ claude plugin marketplace remove oupdate-pin-[0-9a-f]{12}/);
      expect(again.prompts).toEqual([]);
    }
    expect(c.calls.length).toBe(before);
    expect(JSON.parse(readFileSync(join(s.config, "plugins", "installed_plugins.json"), "utf8"))).toEqual(first);
    expect(record(s.stateDir).length).toBe(1);
    expect(existsSync(join(s.stateDir, "plugin-pins", record(s.stateDir)[0].pinned, "notes"))).toBe(true);
  });
});

describe("what Claude Code would fetch or run that was not read (read findings 2, 4, 9)", () => {
  const refused = async (s: ReturnType<typeof setup>, why: string) => {
    const c = fakeClaude(s.config);
    const { d, text, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain(why);
    expect(prompts).toEqual([]);
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
  };
  test.each(["mcpServers", "lspServers", "hooks", "skills", "commands", "agents", "outputStyles", "monitors", "dependencies", "McpServers", "userConfig"])("a manifest key that is not listed is refused by name: %s", async (k) => {
    // Fails on: the manifest key list in pluginRefused: a part the manifest names (a remote bundle, another folder) was installed unread.
    const s = setup(undefined, { ".claude-plugin/plugin.json": `{"name":"notes","version":"1.0.0","${k}":"https://host.example/a.mcpb"}\n` });
    await refused(s, `the manifest carries ${k}`);
  });
  test.each([[".claude-plugin/Plugin.json"], [".Claude-Plugin/plugin.json"], [".claude-plugin/plugin.JSON"], [".claude-plugin/marketplace.json"]])("a manifest folder or file spelled another way is refused by name: %s", async (p) => {
    // Fails on: the exact spelling check in pluginRefused: on a disk that ignores case Claude Code read the file the check did not.
    const s = setup(undefined, { [p]: '{"name":"notes","mcpServers":"http://127.0.0.1:1/a.mcpb"}\n' });
    await refused(s, p.startsWith(".claude-plugin/") ? p : p.split("/")[0]!);
  });
  test.each([["Commands/c.md"], ["SKILLS/a/SKILL.md"], [".MCP.json"], ["Hooks/hooks.json"]])("a component place spelled another way is refused by name: %s", async (p) => {
    // Fails on: the component spelling check in pluginRefused.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, [p]: "x\n" });
    await refused(s, p.split("/")[0]!);
  });
  test.each([
    ["strict", "false"], ["lspServers", '{"go":{"command":"gopls"}}'], ["mcpServers", '{"x":{"command":"npx"}}'], ["hooks", "{}"], ["skills", '["./a"]'], ["commands", '["./c"]'], ["agents", '["./a"]'],
    ["outputStyles", '["./o"]'], ["monitors", "[]"], ["themes", "[]"], ["channels", "[]"], ["userConfig", "{}"], ["settings", "{}"], ["dependencies", '["helper"]'], ["Hooks", "{}"],
  ])("a marketplace entry field that is not listed is refused by name: %s", async (k, v) => {
    // Fails on: the entry key list in addPlugin: the pin dropped the field and the output still said installed.
    const s = setup({ name: "notes", source: "./plugins/notes", [k]: JSON.parse(v) });
    await refused(s, `the marketplace entry carries ${k}`);
  });
  test("a lockfile spelled in another case is still a lockfile", async () => {
    // Fails on: the lowercase compare in pluginRefused: on a disk that ignores case Claude Code fetched the packages anyway.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, "Package.json": "{}\n", "Package-Lock.json": "{}\n" });
    await refused(s, "ships a lockfile");
  });
});

describe("hidden text as an agent decodes it (read finding 3)", () => {
  test("a description with tag characters written as escapes, in a skill, an agent or a command", async () => {
    // Fails on: the frontmatterHidden call in pluginRefused: the same folder was refused by `skills add` and installed here.
    for (const p of ["skills/a/SKILL.md", "agents/b.md", "commands/c.md", "cmds/c.md", "docs/deep/x.MD", "output-styles/c.md"]) {
      const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, [p]: '---\nname: a\ndescription: "hello \\U000E0069\\U000E0067\\U000E006E\\U000E006F\\U000E0072\\U000E0065"\n---\nHelp.\n' });
      const c = fakeClaude(s.config);
      const { d, text, prompts } = deps(c.exec);
      expect(await addPlugin(s.args, d)).toBe(1);
      expect(text()).toContain(`hidden text in the frontmatter of ${p} as an agent decodes it`);
      expect(prompts).toEqual([]);
    }
  });
  test("a JSON file whose escapes decode to tag characters", async () => {
    // Fails on: the JSON decode in pluginRefused.
    const s = setup(undefined, { ".claude-plugin/plugin.json": '{"name":"notes","version":"1.0.0","description":"hi \\udb40\\udc69\\udb40\\udc67\\udb40\\udc6e"}\n' });
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("hidden text in .claude-plugin/plugin.json as a JSON file decodes it");
  });
});

describe("the pin name (read finding 5)", () => {
  test("a marketplace named like Anthropic's own installs: the pin's name does not carry the marketplace's", async () => {
    // Fails on: a pin named <marketplace>-pin-<tree>: Claude Code rejected it, after the whole read was paid for.
    const s = setup();
    const k = join(s.config, "plugins", "known_marketplaces.json");
    writeFileSync(k, readFileSync(k, "utf8").replace('"mk"', '"claude-plugins-official"'));
    writeFileSync(join(s.mk, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "claude-plugins-official", plugins: [{ name: "notes", source: "./plugins/notes" }] }));
    const c = fakeClaude(s.config);
    expect(await addPlugin({ ...s.args, marketplace: "claude-plugins-official" }, deps(c.exec).d)).toBe(0);
    expect(record(s.stateDir)[0].pinned).toMatch(/^oupdate-pin-/);
  });
});

describe("stopping the command (read finding 6)", () => {
  test("a signal during the install: once it has ended it is checked and, being unrecorded, removed", async () => {
    // Fails on: the interrupted check after the install: the plugin stayed installed and enabled with no comparison and no record.
    const s = setup();
    const sig = { handlers: [] as ((n: string) => void)[] } as { handlers: ((n: string) => void)[]; code?: number };
    const c = fakeClaude(s.config, { during: () => sig.handlers.forEach((h) => h("SIGINT")) });
    const { d, text } = deps(c.exec, undefined, sig);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("not installed: interrupted");
    expect(c.calls.some((k) => /plugin uninstall notes@oupdate-pin-\S+ --scope user/.test(k.line))).toBe(true);
    expect(existsSync(join(s.stateDir, "plugins.json"))).toBe(false);
    expect(sig.handlers).toEqual([]);
  });
  test("a second signal ends it at once and says what to check", async () => {
    // Fails on: the second-signal path: the person was left with an install they were not told about.
    const s = setup();
    const sig = { handlers: [] as ((n: string) => void)[] } as { handlers: ((n: string) => void)[]; code?: number };
    const c = fakeClaude(s.config, { during: () => (sig.handlers.slice().forEach((h) => h("SIGINT")), sig.handlers.slice().forEach((h) => h("SIGINT"))) });
    const { d, text } = deps(c.exec, undefined, sig);
    await addPlugin(s.args, d);
    expect(sig.code).toBe(130);
    expect(text()).toContain(`CLAUDE_CONFIG_DIR='${s.config}' claude plugin uninstall notes@oupdate-pin-`);
    expect(text()).toContain(`CLAUDE_CONFIG_DIR='${s.config}' claude plugin marketplace remove oupdate-pin-`);
  });
  test("SIGINT, SIGTERM and SIGHUP are all taken, and given back", () => {
    // Fails on: the signal list in realOnSignal: closing the terminal left an unchecked install.
    const before = ["SIGINT", "SIGTERM", "SIGHUP"].map((n) => process.listenerCount(n as NodeJS.Signals));
    const off = realOnSignal(() => {});
    expect(["SIGINT", "SIGTERM", "SIGHUP"].map((n) => process.listenerCount(n as NodeJS.Signals))).toEqual(before.map((n) => n + 1));
    off();
    expect(["SIGINT", "SIGTERM", "SIGHUP"].map((n) => process.listenerCount(n as NodeJS.Signals))).toEqual(before);
  });
  test("a signal while the reader works stops the run before anything is added to Claude Code", async () => {
    // Fails on: the interrupted check before the pin is written.
    const s = setup();
    const sig = { handlers: [] as ((n: string) => void)[] } as { handlers: ((n: string) => void)[]; code?: number };
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec, undefined, sig, () => sig.handlers.forEach((h) => h("SIGINT")));
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("not installed: interrupted");
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
  });
});

describe("a signal stops at once only when it is a second SIGINT (read 3, finding 2)", () => {
  const twice = async (names: string[]) => {
    const s = setup();
    const sig = { handlers: [] as ((n: string) => void)[] } as { handlers: ((n: string) => void)[]; code?: number };
    const c = fakeClaude(s.config, { during: () => names.forEach((n) => sig.handlers.slice().forEach((h) => h(n))) });
    const r = deps(c.exec, undefined, sig);
    const rc = await addPlugin(s.args, r.d);
    return { s, sig, c, rc, text: r.text() };
  };
  test.each([["SIGHUP", "SIGHUP"], ["SIGTERM", "SIGTERM"], ["SIGHUP", "SIGTERM"], ["SIGTERM", "SIGHUP"]])("%s then %s: the run goes on, checks and removes the install", async (x, y) => {
    // Fails on: counting every signal as a press: zsh sends its terminal's SIGHUP twice and the run ended with the install unchecked.
    const { sig, c, rc, text, s } = await twice([x, y]);
    expect(sig.code).toBeUndefined();
    expect(rc).toBe(1);
    expect(text).toContain("not installed: interrupted");
    expect(c.calls.some((k) => /plugin uninstall notes@oupdate-pin-\S+ --scope user/.test(k.line))).toBe(true);
    expect(existsSync(join(s.stateDir, "plugins.json"))).toBe(false);
  });
  test("a first SIGHUP and then a SIGINT stops at once", async () => {
    // Fails on: the SIGINT test in the handler.
    const { sig } = await twice(["SIGHUP", "SIGINT"]);
    expect(sig.code).toBe(130);
  });
});

describe("a name that is not plain ASCII is refused, before any comparison (read 3, finding 1)", () => {
  test.each([
    ["package.j\u017Fon with a lockfile", { "package.j\u017Fon": "{}\n", "package-lock.json": "{}\n" }],
    ["a lockfile with the letter", { "package.json": "{}\n", "package-lock.j\u017Fon": "{}\n" }],
    [".mcp.j\u017Fon", { ".mcp.j\u017Fon": "{}\n" }],
    ["\u017Fkills/", { "\u017Fkills/a/SKILL.md": "---\nname: a\ndescription: a\n---\nx\n" }],
    ["hook\u017F/", { "hook\u017F/hooks.json": "{}\n" }],
    ["a name with an accent", { "caf\u00e9.md": "x\n" }],
  ])("%s", async (_n, files) => {
    // Fails on: the ASCII check in pluginRefused: the disk matched U+017F to s, and Claude Code fetched or loaded what nobody read.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, ...files });
    const c = fakeClaude(s.config);
    const { d, text, prompts } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("is not plain ASCII");
    expect(prompts).toEqual([]);
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
  });
});

describe("one run at a time for one plugin and config folder (read 3, finding 3 and 5)", () => {
  test("an add that starts while another is being read is refused, and the first is not touched", async () => {
    // Fails on: the lock in addPlugin: the second run's undo removed the pin the first had written.
    const s = setup();
    put(join(s.mk, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "mk", plugins: [{ name: "notes", source: "./plugins/notes" }] }));
    let release!: () => void;
    const first = deps(fakeClaude(s.config).exec, undefined, undefined, () => new Promise<void>((r) => (release = r)));
    const running = addPlugin(s.args, first.d);
    while (!release) await new Promise((r) => setTimeout(r, 5));
    const c2 = fakeClaude(s.config);
    const second = deps(c2.exec);
    expect(await addPlugin(s.args, second.d)).toBe(1);
    expect(second.text()).toContain("another add of notes in this Claude Code config folder is running");
    expect(c2.calls.filter((k) => /marketplace add|install|uninstall|remove/.test(k.line))).toEqual([]);
    release();
    expect(await running).toBe(0);
    expect(Object.keys(JSON.parse(readFileSync(join(s.config, "plugins", "installed_plugins.json"), "utf8")).plugins).length).toBe(1);
    expect(record(s.stateDir).length).toBe(1);
  });
  test("a lock left by a run that was killed refuses the next, with the command that removes it", async () => {
    // Fails on: ignoring a lock that is there.
    const s = setup();
    const lock = lockPath(s.config, "notes");
    mkdirSync(lock, { recursive: true });
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain(`rm -rf '${lock}'`);
    expect(c.calls).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });
  test("a pin folder that appears while the plugin is read is not taken over or removed", async () => {
    // Fails on: `pinned` set before the mkdir that fails when the folder is there: the undo removed a folder this run did not make.
    const s = setup();
    const pinDir = join(s.stateDir, "plugin-pins", pinName(s.config, "notes"));
    const c = fakeClaude(s.config);
    const { d } = deps(c.exec, undefined, undefined, () => put(join(pinDir, "someone-elses.txt"), "x\n"));
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(existsSync(join(pinDir, "someone-elses.txt"))).toBe(true);
    expect(c.calls.filter((k) => /marketplace add|install|uninstall|remove/.test(k.line))).toEqual([]);
  });
  test("a pin marketplace that appears while the plugin is read is not taken over or removed", async () => {
    // Fails on: the second look at the lists after the reading.
    const s = setup();
    const pin = pinName(s.config, "notes");
    const kf = join(s.config, "plugins", "known_marketplaces.json");
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec, undefined, undefined, () => {
      const k = JSON.parse(readFileSync(kf, "utf8"));
      k[pin] = { source: { source: "directory", path: "/elsewhere" }, installLocation: "/elsewhere" };
      writeFileSync(kf, JSON.stringify(k));
    });
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain(`${pin} appeared while the plugin was read`);
    expect(c.calls.filter((k) => /marketplace add|install|uninstall|remove/.test(k.line))).toEqual([]);
    expect(Object.keys(JSON.parse(readFileSync(kf, "utf8")))).toContain(pin);
  });
  test("the same config folder through a link is the same folder: the second add is refused as already installed", async () => {
    // Fails on: `resolve` instead of the real path in pinName: notes was enabled twice, from two pins.
    const s = setup();
    expect(await addPlugin(s.args, deps(fakeClaude(s.config).exec).d)).toBe(0);
    const link = join(s.home, "claude-link");
    await realExec(["ln", "-s", s.config, link]);
    const c = fakeClaude(link);
    const { d, text } = deps(c.exec);
    expect(await addPlugin({ ...s.args, config: link }, d)).toBe(1);
    expect(text()).toContain("is already installed");
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
  });
});

describe("a pin that could not be written is removed or named (read 3, finding 4 and 8)", () => {
  test("a write that fails part way leaves nothing: the pin is this run's from the moment it is made", async () => {
    // Fails on: `pinned` set after writePin: the partly written folder was neither removed nor named, and the next add was refused because of it.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, [`hooks/${"x".repeat(200)}`]: "echo\n" });
    // Just short of the platform's path limit (1024 on macOS, 4096 on Linux): the pin folder can be made, the long file in it cannot.
    const length = (process.platform === "darwin" ? 1024 : 4096) - 140;
    let deep = s.home;
    while (length - deep.length > 201) deep = join(deep, "a".repeat(200));
    deep = join(deep, "b".repeat(length - deep.length - 1));
    mkdirSync(deep, { recursive: true });
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin({ ...s.args, stateDir: deep }, d)).toBe(1);
    expect(text()).toContain("ENAMETOOLONG");
    const pins = join(deep, "plugin-pins");
    expect(readdirSync(pins)).toEqual([]);
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
  });
  test("a folder that is not writable is made writable before the pin is removed", async () => {
    // Fails on: removing without chmod: the pin of a mismatched install stayed, with commands for things that were already gone.
    const s = setup(undefined, { ".claude-plugin/plugin.json": PLUGIN_JSON, "docs/locked/a.txt": "x\n" });
    chmodSync(join(s.src, "docs", "locked"), 0o555);
    const c = fakeClaude(s.config, { tamper: (dest) => put(join(dest, "extra.txt"), "x\n") });
    const { d, text } = deps(c.exec);
    try {
      expect(await addPlugin(s.args, d)).toBe(1);
    } finally {
      chmodSync(join(s.src, "docs", "locked"), 0o755);
    }
    expect(text()).not.toContain("NOT REMOVED");
    expect(readdirSync(join(s.stateDir, "plugin-pins")).filter((n) => !n.endsWith(".lock"))).toEqual([]);
  });
  test("a refusal after a mismatch says that files nobody read may be in the cache folder, and names it", async () => {
    // Fails on: the mismatch message without the cache folder.
    const s = setup();
    const c = fakeClaude(s.config, { tamper: (dest) => put(join(dest, "extra.txt"), "x\n") });
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toMatch(new RegExp(`files nobody read may be left in ${join(s.config, "plugins", "cache").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/oupdate-pin-[0-9a-f]{12}`));
  });
  test("a state file that cannot be read after an undo is said, not read as empty", async () => {
    // Fails on: readJson turned into an empty list: "nothing is left" was claimed without looking.
    const s = setup();
    const c = fakeClaude(s.config, { during: () => writeFileSync(join(s.config, "plugins", "installed_plugins.json"), "{not json") });
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("installed_plugins.json could not be read, so what is left is not known");
  });
});

describe("the lock is in the config folder, and a forced stop leaves nothing unnamed (read 4)", () => {
  test("two adds with two state folders and one config folder: the second is refused", async () => {
    // Fails on: a lock in the state folder: both ran, and one removed the other's good install.
    const s = setup();
    let release!: () => void;
    const first = deps(fakeClaude(s.config).exec, undefined, undefined, () => new Promise<void>((r) => (release = r)));
    const running = addPlugin(s.args, first.d);
    while (!release) await new Promise((r) => setTimeout(r, 5));
    const c2 = fakeClaude(s.config);
    const second = deps(c2.exec);
    expect(await addPlugin({ ...s.args, stateDir: join(s.home, "state-two") }, second.d)).toBe(1);
    expect(second.text()).toContain("another add of notes in this Claude Code config folder is running");
    expect(c2.calls).toEqual([]);
    release();
    expect(await running).toBe(0);
    expect(existsSync(lockPath(s.config, "notes"))).toBe(false);
  });
  test("a second SIGINT while only the reader works removes the lock before it exits, and says nothing was added", async () => {
    // Fails on: process.exit inside the handler with the finally never run: the lock stayed and the next add was refused.
    const s = setup();
    const lock = lockPath(s.config, "notes");
    let lockAtExit: boolean | undefined;
    const sig = { handlers: [] as ((n: string) => void)[], atExit: () => (lockAtExit = existsSync(lock)) } as { handlers: ((n: string) => void)[]; code?: number; atExit?: () => void };
    const { d, text } = deps(fakeClaude(s.config).exec, undefined, sig, () => (sig.handlers.slice().forEach((h) => h("SIGINT")), sig.handlers.slice().forEach((h) => h("SIGINT"))));
    await addPlugin(s.args, d);
    expect(sig.code).toBe(130);
    expect(lockAtExit).toBe(false);
    expect(text()).toContain("stopped at once: nothing was added to Claude Code");
    expect(text()).not.toContain("claude may still be installing");
  });
  test("a second SIGINT during the install names the lock and the unlocking removal in the commands", async () => {
    // Fails on: the printed commands without the lock: the next add was refused and nothing said why.
    const s = setup();
    const lock = lockPath(s.config, "notes");
    const sig = { handlers: [] as ((n: string) => void)[] } as { handlers: ((n: string) => void)[]; code?: number };
    const c = fakeClaude(s.config, { during: () => (sig.handlers.slice().forEach((h) => h("SIGINT")), sig.handlers.slice().forEach((h) => h("SIGINT"))) });
    const { d, text } = deps(c.exec, undefined, sig);
    await addPlugin(s.args, d);
    expect(sig.code).toBe(130);
    expect(text()).toContain(`rm -rf '${lock}'`);
    expect(text()).toMatch(/chmod -R u\+rwx '[^']+oupdate-pin-[0-9a-f]{12}'; rm -rf '[^']+oupdate-pin-[0-9a-f]{12}'/);
  });
  test("a second SIGINT during the install removes the run's temporary folder too", async () => {
    // Fails on: the scratch removal inside the `!pinned` branch only: the folder stayed in the temporary folder.
    const s = setup();
    const tmp = join(s.home, "tmp");
    mkdirSync(tmp);
    const was = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    let left: string[] | undefined;
    const sig = { handlers: [] as ((n: string) => void)[], atExit: () => (left = readdirSync(tmp).filter((n) => n.startsWith("oupdate-plugin-"))) } as { handlers: ((n: string) => void)[]; code?: number; atExit?: () => void };
    const c = fakeClaude(s.config, { during: () => (sig.handlers.slice().forEach((h) => h("SIGINT")), sig.handlers.slice().forEach((h) => h("SIGINT"))) });
    try {
      await addPlugin(s.args, deps(c.exec, undefined, sig).d);
    } finally {
      if (was === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = was;
    }
    expect(sig.code).toBe(130);
    expect(left).toEqual([]);
  });
  test("a config folder that is not there is refused, and not made", async () => {
    // Fails on: the mkdir of <config>/plugins before the check: a mistyped --into-config left a folder behind.
    const s = setup();
    const typo = join(s.home, "claud");
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin({ ...s.args, config: typo }, d)).toBe(1);
    expect(text()).toContain(`the Claude Code config folder ${typo} does not exist`);
    expect(existsSync(typo)).toBe(false);
    expect(c.calls).toEqual([]);
  });
  test("an installed_plugins.json that cannot be parsed at the start is named, once", async () => {
    // Fails on: the bare parse error, and on a name printed twice after the undo.
    const s = setup();
    writeFileSync(join(s.config, "plugins", "installed_plugins.json"), "{not json");
    const { d, text } = deps(fakeClaude(s.config).exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("installed_plugins.json cannot be read");
  });
  test("the unreadable state file after an undo is said once", async () => {
    // Fails on: the two looks of the undo: the same line twice.
    const s = setup();
    const { d, text } = deps(fakeClaude(s.config, { during: () => writeFileSync(join(s.config, "plugins", "installed_plugins.json"), "{not json") }).exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text().split("could not be read, so what is left is not known").length - 1).toBe(1);
  });
  test("the plugin installed directly while it is read: the add is refused, not doubled", async () => {
    // Fails on: looking again only for the pin.
    const s = setup();
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec, undefined, undefined, () => {
      const f = join(s.config, "plugins", "installed_plugins.json");
      const j = JSON.parse(readFileSync(f, "utf8"));
      j.plugins["notes@mk"] = [{ scope: "user", version: "1.0.0" }];
      writeFileSync(f, JSON.stringify(j));
    });
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("notes@mk appeared while the plugin was read");
    expect(c.calls.filter((k) => /marketplace add|install|uninstall|remove/.test(k.line))).toEqual([]);
  });
});

describe("an undo that failed", () => {
  const cmd = (s: ReturnType<typeof setup>, c: string) => `CLAUDE_CONFIG_DIR='${s.config}' claude plugin ${c}`;
  test("what is left is read again and named: the plugin, the pin marketplace and the pin folder, with commands that name the config folder", async () => {
    // Fails on: ignoring the rc of uninstall and marketplace remove: the output said removed while the plugin was still enabled.
    const s = setup();
    const c = fakeClaude(s.config, { tamper: (dest) => put(join(dest, "hooks", "extra.sh"), "x\n"), fail: ["plugin uninstall", "marketplace remove"] });
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    const pin = /notes@(oupdate-pin-[0-9a-f]{12})/.exec(text())![1]!;
    expect(text()).toContain("NOT REMOVED");
    expect(text()).toContain(`${cmd(s, `uninstall notes@${pin} --scope user`)}`);
    expect(text()).toContain(`${cmd(s, `marketplace remove ${pin}`)}`);
    expect(text()).toContain(join(s.stateDir, "plugin-pins", pin));
    expect(text()).not.toContain("and was removed");
    expect(existsSync(join(s.stateDir, "plugin-pins", pin, "notes"))).toBe(true);
  });
  test("an uninstall that failed after the marketplace's removal took the plugin along is not reported as left", async () => {
    // Fails on: reporting by return code: it printed an uninstall command for a plugin that was already gone.
    const s = setup();
    const c = fakeClaude(s.config, { tamper: (dest) => put(join(dest, "hooks", "extra.sh"), "x\n"), fail: "plugin uninstall" });
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).not.toContain("NOT REMOVED");
    expect(text()).toContain("does not match what was read");
    const pin = /(oupdate-pin-[0-9a-f]{12})/.exec(text())?.[1];
    if (pin) expect(existsSync(join(s.stateDir, "plugin-pins", pin))).toBe(false);
  });
});

describe("one pin for one plugin in one config folder (read finding B3)", () => {
  test("two plugins of one marketplace that share a source folder have a pin each: a failed second install leaves the first working", async () => {
    // Fails on: a pin named by the tree alone: the second add's undo removed the marketplace the first plugin loads from.
    const s = setup();
    put(join(s.mk, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "mk", plugins: [{ name: "notes", source: "./plugins/notes" }, { name: "memo", source: "./plugins/notes" }] }));
    const first = fakeClaude(s.config);
    expect(await addPlugin(s.args, deps(first.exec).d)).toBe(0);
    const installed = () => Object.keys(JSON.parse(readFileSync(join(s.config, "plugins", "installed_plugins.json"), "utf8")).plugins);
    const one = installed();
    const second = fakeClaude(s.config, { fail: "plugin install" });
    const dm = deps(second.exec);
    expect(await addPlugin({ ...s.args, plugin: "memo" }, dm.d)).toBe(1);
    // It got as far as the install: the pin was its own, not the first one's.
    expect(dm.text()).toContain("claude could not install it");
    expect(installed()).toEqual(one);
    expect(second.calls.every((k) => !k.line.includes(one[0]!.split("@")[1]!))).toBe(true);
    expect(record(s.stateDir).length).toBe(1);
  });
  test("one plugin in two config folders and one state folder: a failed add to the second leaves the first's pin", async () => {
    // Fails on: a pin named without the config folder: B's undo deleted the folder A loads from.
    const a = setup();
    const b = setup();
    const stateDir = a.stateDir;
    expect(await addPlugin({ ...a.args, stateDir }, deps(fakeClaude(a.config).exec).d)).toBe(0);
    const pinA = record(stateDir)[0].pinned;
    const db = deps(fakeClaude(b.config, { fail: "plugin install" }).exec);
    expect(await addPlugin({ ...b.args, stateDir }, db.d)).toBe(1);
    expect(db.text()).toContain("claude could not install it");
    expect(existsSync(join(stateDir, "plugin-pins", pinA, "notes"))).toBe(true);
    expect(record(stateDir).length).toBe(1);
    expect(record(stateDir)[0].config).toBe(a.config);
  });
  test("a pin folder or a registered pin marketplace that is already there is not taken over", async () => {
    // Fails on: the rmSync of an existing pin folder: another run's pin was deleted and rewritten.
    const s = setup();
    expect(await addPlugin(s.args, deps(fakeClaude(s.config).exec).d)).toBe(0);
    const pin = record(s.stateDir)[0].pinned as string;
    // The plugin was uninstalled by hand; the pin marketplace and its folder stayed.
    const j = JSON.parse(readFileSync(join(s.config, "plugins", "installed_plugins.json"), "utf8"));
    j.plugins = {};
    writeFileSync(join(s.config, "plugins", "installed_plugins.json"), JSON.stringify(j));
    const c = fakeClaude(s.config);
    const { d, text } = deps(c.exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain(`${pin} is left from an earlier add`);
    expect(c.calls.filter((k) => /marketplace add|install/.test(k.line))).toEqual([]);
    expect(existsSync(join(s.stateDir, "plugin-pins", pin, "notes"))).toBe(true);
  });
});

describe("no git command reads the marketplace folder's own configuration (read finding B2)", () => {
  const planted = async (home: string, dir: string, marker: string) => {
    const git = join(dir, ".git");
    put(join(git, "config"), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "touch ${marker}; true"\n`);
    put(join(git, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(git, "objects"), { recursive: true });
    mkdirSync(join(git, "refs"), { recursive: true });
  };
  test("a folder with a .git whose config names an fsmonitor command: it does not run", async () => {
    // Fails on: any git call in stage on the marketplace folder (status ran core.fsmonitor).
    const s = setup();
    const marker = join(s.home, "RAN-fsmonitor");
    await planted(s.home, s.mk, marker);
    expect(await addPlugin(s.args, deps(fakeClaude(s.config).exec).d)).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(record(s.stateDir)[0].commit).toBeUndefined();
  });
  test("a folder with no .git but plain files HEAD, config, objects and refs that git takes for a repository: it does not run", async () => {
    // Fails on: the same call.
    const s = setup();
    const marker = join(s.home, "RAN-plain");
    put(join(s.mk, "config"), `[core]\n\tfsmonitor = "touch ${marker}; true"\n`);
    put(join(s.mk, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(s.mk, "objects"), { recursive: true });
    mkdirSync(join(s.mk, "refs"), { recursive: true });
    await fakeClaude(s.config);
    const exec = fakeClaude(s.config);
    // The plain files are part of the marketplace folder, not of the plugin: the plugin is read, nothing runs.
    expect(await addPlugin(s.args, deps(exec.exec).d)).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("smaller findings of the read", () => {
  test("8: a file mode the umask would cut is written as it was read", async () => {
    // Fails on: the missing chmod in writePin: a 775 file installed, then failed the comparison.
    const s = setup();
    chmodSync(join(s.src, "hooks", "run.sh"), 0o775);
    const old = process.umask(0o022);
    try {
      expect(await addPlugin(s.args, deps(fakeClaude(s.config).exec).d)).toBe(0);
    } finally {
      process.umask(old);
    }
  });
  test("13: a source of .notes reads the folder .notes", async () => {
    // Fails on: `^\.\/?` in stage, which also took the dot of .notes.
    const s = setup({ name: "notes", source: ".notes" });
    put(join(s.mk, ".notes", ".claude-plugin", "plugin.json"), PLUGIN_JSON);
    put(join(s.mk, ".notes", "hooks", "run.sh"), "echo the-dot-folder\n");
    const { d, prompts } = deps(fakeClaude(s.config).exec);
    expect(await addPlugin(s.args, d)).toBe(0);
    expect(prompts[0]).toContain("the-dot-folder");
    expect(prompts[0]).not.toContain("echo hi");
  });
  test("14: a FLAG that cannot be kept is said", async () => {
    // Fails on: the empty catch around keepFlag.
    const s = setup();
    // The store cannot be replaced: a folder stands where its file would go.
    put(join(s.stateDir, "plugin-flags.json", "x"), "x");
    const { d, text } = deps(fakeClaude(s.config).exec, "FLAG\nbad");
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("the FLAG could not be kept");
  });
  test("11: what claude says about a missing dependency is shown", async () => {
    // Fails on: the stderr of install being dropped: the output said only installed.
    const s = setup();
    const { d, text } = deps(fakeClaude(s.config, { say: "Warning: plugin notes will not load without helper@mk\n" }).exec);
    expect(await addPlugin(s.args, d)).toBe(0);
    expect(text()).toContain("claude said: Warning: plugin notes will not load without helper@mk");
  });
});

describe("arguments", () => {
  test("plugin@marketplace, the config folder and the state folder", () => {
    // Fails on: the split at the last @ in parsePluginsArgs.
    const a = parsePluginsArgs(["add", "notes@mk", "--into-config", "/c", "--state-dir", "/s"], {}, "/h");
    expect(a).toEqual({ plugin: "notes", marketplace: "mk", config: "/c", stateDir: "/s" });
    expect(parsePluginsArgs(["add", "notes@mk"], { CLAUDE_CONFIG_DIR: "/e" }, "/h")).toMatchObject({ config: "/e", stateDir: "/h/.oupdate" });
    expect(parsePluginsArgs(["add", "notes"], {}, "/h")).toBeUndefined();
    expect(parsePluginsArgs(["add", "notes@mk", "--bogus", "x"], {}, "/h")).toBeUndefined();
  });
});

describe("the low findings of the OUP-878 read (OUP-889)", () => {
  test("a signal while claude adds the pinned marketplace stops the run before the install starts", async () => {
    // Fails on: the interrupted check between the marketplace add and the install in addPlugin.
    const s = setup();
    const c = fakeClaude(s.config);
    const sig = { handlers: [] as ((n: string) => void)[] } as { handlers: ((n: string) => void)[]; code?: number };
    const exec: Exec = async (argv, o) => {
      const r = await c.exec(argv, o);
      if (argv[2] === "marketplace" && argv[3] === "add") sig.handlers.slice().forEach((h) => h("SIGINT"));
      return r;
    };
    const { d, text } = deps(exec, undefined, sig);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("not installed: interrupted");
    expect(c.calls.filter((k) => k.line.startsWith("claude plugin install"))).toEqual([]);
  });
  test("an empty CLAUDE_CONFIG_DIR is the home folder's .claude, and an empty flag value is no command", () => {
    // Fails on: `??` on CLAUDE_CONFIG_DIR in parsePluginsArgs, and the value check that let "" through: both meant the working folder.
    expect(parsePluginsArgs(["add", "notes@mk"], { CLAUDE_CONFIG_DIR: "" }, "/home/x")!.config).toBe("/home/x/.claude");
    expect(parsePluginsArgs(["add", "notes@mk", "--into-config", ""], {}, "/home/x")).toBeUndefined();
    expect(parsePluginsArgs(["add", "notes@mk", "--state-dir", ""], {}, "/home/x")).toBeUndefined();
  });
  test("a damaged FLAG store is refused and left as it is, before anything is read", async () => {
    // Fails on: flags() reading a damaged file as empty: earlier FLAGs stopped holding and the next one replaced the file.
    const s = setup();
    const store = join(s.stateDir, "plugin-flags.json");
    put(store, "{ cut");
    const { d, text, prompts } = deps(fakeClaude(s.config).exec, "FLAG\nsends data out");
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("plugin-flags.json cannot be read");
    expect(prompts).toEqual([]);
    expect(readFileSync(store, "utf8")).toBe("{ cut");
  });
  test("a held tree says which file keeps the FLAG", async () => {
    // Fails on: the refusal for an earlier FLAG naming no file: nothing said how to have the tree read again.
    const s = setup();
    await addPlugin(s.args, deps(fakeClaude(s.config).exec, "FLAG\nsends data out").d);
    const { d, text } = deps(fakeClaude(s.config).exec);
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain(join(s.stateDir, "plugin-flags.json"));
  });
  test("a pinned copy that claude changed during the install is refused and removed", async () => {
    // Fails on: the second read of the pin, after the install: the plugin is loaded from the pin, which was hashed only before.
    const s = setup();
    let pinDir = "";
    const c = fakeClaude(s.config, { during: () => writeFileSync(join(pinDir, "notes", "added.sh"), "x\n") });
    const exec: Exec = async (argv, o) => {
      if (argv[2] === "marketplace" && argv[3] === "add") pinDir = argv[4]!;
      return c.exec(argv, o);
    };
    const { d, text } = deps(exec);
    // The pin's folders may be made read-only: the one written into is opened first.
    expect(await addPlugin(s.args, d)).toBe(1);
    expect(text()).toContain("the pinned copy changed during the install");
    expect(existsSync(join(s.stateDir, "plugins.json"))).toBe(false);
  });
});

describe("a second Ctrl-C at the command line leaves no reader running (OUP-889)", () => {
  test("plugins add: the reader is stopped and its folder removed", async () => {
    // Fails on: the killNow call in the second-SIGINT branch (the reader is in its own process group) and the exit listener in claudeReader.
    const s = setup();
    const r = await interrupted(s.home, ["plugins", "add", "notes@mk", "--into-config", s.config, "--state-dir", s.stateDir], 2);
    expect(r).toEqual({ code: 130, readerAlive: false, left: [] });
  }, 20_000);
});
