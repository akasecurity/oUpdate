// The agent skills inventory (OUP-482): which skill folders a host has and the content of each, read-only, and the drift between hosts' saved reports.
import { describe, expect, test } from "bun:test";
import { skillsLines, type SkillsFs } from "../../src/apply/skills-inventory.ts";
import { pluginDrift as drift } from "../../src/apply/plugin-inventory.ts";
import type { Tree, TreeEntry } from "../../src/apply/tree.ts";
import { growthOnAsync, HANG_GUARD_MS, linearLimit } from "../machine-speed.ts";

const skillsDrift = (r: { name: string; text: string }[]) => drift(r, "skills");
const enc = new TextEncoder();
const file = (text: string, mode = 0o644): TreeEntry => ({ kind: "file", mode, bytes: enc.encode(text) }) as TreeEntry;
/** dirs: folder -> { skill name -> { relative file -> text } }; a name mapped to null is a plain file in the folder; a folder mapped to null cannot be listed. */
const fsOf = (dirs: Record<string, Record<string, Record<string, string> | null> | null>, links: Record<string, string> = {}): SkillsFs => ({
  link: async (p) => links[p],
  kind: async (d) => (d in dirs ? (dirs[d] ? "dir" : "error") : "absent"),
  isDir: async (p) => {
    const i = p.lastIndexOf("/");
    const v = dirs[p.slice(0, i)]?.[p.slice(i + 1)];
    return v !== null && v !== undefined;
  },
  listDir: async (d) => {
    if (dirs[d]) return Object.keys(dirs[d]!).sort();
    const i = d.lastIndexOf("/");
    const skill = dirs[d.slice(0, i)]?.[d.slice(i + 1)];
    return skill ? Object.keys(skill).sort() : undefined;
  },
  tree: (p): Tree => {
    const i = p.lastIndexOf("/");
    const skill = dirs[p.slice(0, i)]?.[p.slice(i + 1)];
    if (!skill) return { ok: false, why: "not a directory" };
    return { ok: true, files: new Map([[".", { kind: "dir", mode: 0o755 } as TreeEntry], ...Object.entries(skill).map(([k, v]) => [k, file(v)] as [string, TreeEntry])]) };
  },
});
const SK = "/srv/a/.claude/skills";
const md = (version?: string) => `---\nname: example-skill\ndescription: x\n${version ? `version: ${version}\n` : ""}---\nbody\n`;

describe("skills inventory", () => {
  test("a line per skill folder: its tree hash, file count and the SKILL.md version; a dot folder is a skill; a plain file is `notskill`; a folder with no SKILL.md is `notskill`", async () => {
    const lines = await skillsLines(fsOf({ [SK]: { "example-skill": { "SKILL.md": md("1.2.3"), "ref.md": "r" }, "no-version": { "SKILL.md": md() }, ".system": { "SKILL.md": md() }, "loose.txt": null, "empty-dir": { "x.txt": "y" } } }), { host: "host-a", dirs: [SK] });
    expect(lines[0]).toBe("host host-a kind=skills");
    const a = lines.find((l) => l.includes(" skill example-skill "))!;
    expect(a).toMatch(new RegExp(`^skills ${SK} skill example-skill tree=[0-9a-f]{12} files=2 version=1.2.3$`));
    expect(lines.find((l) => l.includes(" skill no-version "))).toMatch(/files=1 version=-$/);
    expect(lines.find((l) => l.includes(" skill .system "))).toMatch(/files=1 version=-$/); // a dot folder is a skill folder like any other
    expect(lines).toContain(`skills ${SK} notskill loose.txt`); // a plain file at the top is a row, not silence
    expect(lines.find((l) => l.includes(" notskill empty-dir "))).toMatch(/ notskill empty-dir tree=[0-9a-f]{12} files=1$/);
    expect(lines.at(-1)).toBe(`end ${lines.length - 2}`);
  });
  test("the tree hash follows the content: a changed byte in any file changes it, a renamed folder does not", async () => {
    const h = async (files: Record<string, string>, name = "s") => (await skillsLines(fsOf({ [SK]: { [name]: files } }), { host: "h", dirs: [SK] })).find((l) => l.includes(" skill "))!.match(/tree=([0-9a-f]{12})/)![1];
    expect(await h({ "SKILL.md": md("1"), "a.md": "x" })).toBe(await h({ "SKILL.md": md("1"), "a.md": "x" }, "renamed"));
    expect(await h({ "SKILL.md": md("1"), "a.md": "x" })).not.toBe(await h({ "SKILL.md": md("1"), "a.md": "y" }));
  });
  test("a missing folder is `absent` (no exit code effect); one that cannot be listed is an unreadable line", async () => {
    const lines = await skillsLines(fsOf({ "/srv/b": null }), { host: "h", dirs: ["/srv/b", "/srv/missing"] });
    expect(lines).toContain("skills /srv/b unreadable cannot be read");
    expect(lines).toContain("skills /srv/missing absent");
  });
  test("a folder whose tree cannot be read (a FIFO inside, over the file cap, an unreadable file) is an unreadable line with the reason, not a skill without content", async () => {
    const f = fsOf({ [SK]: { s: { "SKILL.md": md() } } });
    const lines = await skillsLines({ ...f, tree: () => ({ ok: false, why: "more than 5000 files or 67108864 bytes" }) }, { host: "h", dirs: [SK] });
    expect(lines).toContain(`skills ${SK} unreadable s more_than_5000_files_or_67108864_bytes`.replace(/_/g, "\\u{20}"));
  });
  test("drift: a skill on different content or version is a row naming each host; absent on one host is `absent`; equal is nothing", async () => {
    const rep = async (host: string, files: Record<string, string> | null) => ({ name: host, text: (await skillsLines(fsOf({ [SK]: files ? { s: files } : { other: { "SKILL.md": md() } } }), { host, dirs: [SK] })).join("\n") });
    const a = await rep("host-a", { "SKILL.md": md("1") });
    const same = await rep("host-b", { "SKILL.md": md("1") });
    expect(skillsDrift([a, same]).lines.filter((l) => l.includes(" s:"))).toEqual([]);
    const changed = await rep("host-b", { "SKILL.md": md("2") });
    const r = skillsDrift([a, changed]);
    expect(r.lines.some((l) => l.startsWith("drift skills .claude/skills/s: host-a tree=") && l.includes("| host-b tree=") && l.includes("version=2"))).toBe(true);
    const gone = await rep("host-b", null);
    expect(skillsDrift([a, gone]).lines.some((l) => l.startsWith("drift skills .claude/skills/s: host-a tree=") && l.endsWith("| host-b no row"))).toBe(true);
  });
  test("--compare exits 1 for each unreadable class (a folder that cannot be listed, a tree that cannot be read) and not for an absent folder", async () => {
    const good = { name: "a", text: (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": md() } } }), { host: "host-a", dirs: [SK] })).join("\n") };
    const rep = async (fs: SkillsFs, dirs: string[]) => ({ name: "b", text: (await skillsLines(fs, { host: "host-b", dirs })).join("\n") });
    const noList = skillsDrift([good, await rep(fsOf({ "/srv/b": null }), ["/srv/b"])]);
    expect(noList.rc).toBe(1);
    const base = fsOf({ [SK]: { s: { "SKILL.md": md() } } });
    const noTree = skillsDrift([good, await rep({ ...base, tree: () => ({ ok: false, why: "x" }) }, [SK])]);
    expect(noTree.rc).toBe(1);
    expect(noTree.lines.some((l) => l.startsWith("unreadable host-b s "))).toBe(true);
    const absent = skillsDrift([good, await rep(fsOf({}), ["/srv/missing"])]);
    expect(absent.rc).toBe(0);
  });
  test("an unknown field in a skills line, a truncated report or a joined one is unreadable like the other reports", async () => {
    const ok = (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": md() } } }), { host: "host-a", dirs: [SK] })).join("\n");
    const other = { name: "b", text: (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": md() } } }), { host: "host-b", dirs: [SK] })).join("\n") };
    expect(skillsDrift([{ name: "a", text: ok.replace(/\nend \d+$/, "") }, other]).rc).toBe(1);
    expect(skillsDrift([{ name: "a", text: ok.replace("version=-", "version=- extra") }, other]).rc).toBe(1);
  });
});

describe("the version in the frontmatter", () => {
  const ver = async (text: string) => (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": text } } }), { host: "h", dirs: [SK] })).find((l) => l.includes(" skill s "))!.match(/version=(\S+)$/)![1];
  test("a top-level version, a nested metadata.version, quoted or not; nothing outside the frontmatter block", async () => {
    // Fails on: the metadata.version branch of frontmatterVersion (skills-inventory.ts): an Impeccable-style SKILL.md keeps its version under metadata.
    expect(await ver("---\nname: x\nversion: 1.2.3\n---\nbody")).toBe("1.2.3");
    expect(await ver("---\nname: x\nmetadata:\n  version: 4.8.0\n  author: y\n---\nbody")).toBe("4.8.0");
    expect(await ver('---\nname: x\nmetadata:\n  version: "4.8.1"\n---\n')).toBe("4.8.1");
    expect(await ver("---\nname: x\nmetadata:\n  other: 1\n---\nversion: 9\n")).toBe("-");
    expect(await ver("---\nname: x\nlicense: y\nmetadata:\n  note: a\nversion: 2.0\n---\n")).toBe("2.0");
    expect(await ver("---\nname: x\nversion: 2.0\nmetadata:\n  version: 1.0\n---\n")).toBe("2.0");
    expect(await ver("---\nname: x\nother:\n  version: 7.7\n---\n")).toBe("-");
  });
});

describe("the third independent read (this head's read of 1b3dd26)", () => {
  const rep = async (host: string, dirsMap: Record<string, Record<string, Record<string, string> | null> | null>, dirs: string[]) => ({ name: host, text: (await skillsLines(fsOf(dirsMap), { host, dirs })).join("\n") });
  test("the same skill in two folders is two rows (swapped or only in one folder is drift)", async () => {
    // Fails on: the folder in the row key (parseReport, plugin-inventory.ts): rows were keyed by the skill name alone and merged as a set.
    const A = "/srv/a/.claude/skills";
    const B = "/srv/a/.codex/skills";
    const x = { "SKILL.md": md("1") };
    const y = { "SKILL.md": md("2") };
    const h1 = await rep("host-a", { [A]: { sk: x }, [B]: { sk: y } }, [A, B]);
    const h2 = await rep("host-b", { [A]: { sk: y }, [B]: { sk: x } }, [A, B]);
    expect(skillsDrift([h1, h2]).lines.length).toBe(2);
    const h3 = await rep("host-c", { [A]: { sk: x }, [B]: { sk: x } }, [A, B]);
    const h4 = await rep("host-d", { [A]: { sk: x }, [B]: {} }, [A, B]);
    expect(skillsDrift([h3, h4]).lines).toEqual(["drift skills .codex/skills/: host-c present | host-d empty", "drift skills .codex/skills/sk: host-c tree=" + /tree=([0-9a-f]{12})/.exec(h3.text.split("\n").find((l) => l.includes(".codex") && l.includes(" skill sk "))!)![1] + " files=1 version=1 | host-d no row"]);
    const h5 = await rep("host-e", { ["/srv/z/.claude/skills"]: { sk: x }, ["/srv/z/.codex/skills"]: { sk: x } }, ["/srv/z/.claude/skills", "/srv/z/.codex/skills"]);
    expect(skillsDrift([h3, h5]).lines).toEqual([]);
  });
  test("a skill folder that cannot be read is an unreadable line, not a skill that is not there", async () => {
    // Fails on: the isDir test before the tree read (skills-inventory.ts): an unlistable folder was skipped like a plain file.
    const f = fsOf({ [SK]: { locked: { "SKILL.md": "x" } } });
    const lines = await skillsLines({ ...f, tree: () => ({ ok: false, why: "EACCES" }) }, { host: "h", dirs: [SK] });
    expect(lines).toContain(`skills ${SK} unreadable locked EACCES`);
  });
  test("a permission error on the skills folder is unreadable, only a missing one is absent", async () => {
    const lines = await skillsLines(fsOf({ "/srv/denied": null }), { host: "h", dirs: ["/srv/denied", "/srv/none"] });
    expect(lines).toContain("skills /srv/denied unreadable cannot be read");
    expect(lines).toContain("skills /srv/none absent");
  });
  test("a long version line does not take quadratic time", async () => {
    // Fails on: the linear version parse in frontmatterVersion: the lazy-quantifier regex took 27 s at 100k and 111 s at 200k.
    // The judgement is the growth of the read's CPU time (growthOnAsync, against a fake file system that answers at once) on inputs built before the timing starts:
    // 4 times the run gives about 4 for a linear parse and 16 for a quadratic one; the limit lies between. No number of milliseconds is compared.
    const fsWith = (pairs: number) => fsOf({ [SK]: { s: { "SKILL.md": `---\nname: x\nversion: a${" \t".repeat(pairs)}b\n---\n` } } });
    const read = (f: SkillsFs) => skillsLines(f, { host: "h", dirs: [SK] });
    expect(await growthOnAsync(read, fsWith(25_000), fsWith(100_000), { rounds: 3 })).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS);
  test("the hash covers .package-lock.json too", async () => {
    const h = async (v: string) => (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": md(), ".package-lock.json": v } } }), { host: "h", dirs: [SK] })).find((l) => l.includes(" skill s "))!.match(/tree=([0-9a-f]{12})/)![1];
    expect(await h("a")).not.toBe(await h("b"));
  });
  test("a report with terminal escape bytes is not printed raw by --compare", async () => {
    const r = skillsDrift([{ name: "a\x1b[2Kx", text: "host a\x1b[2Kb\nend 0" }, { name: "b", text: "host b\nskills /x unreadable n\x1b]0;pwn\x07\nend 1" }]);
    expect(r.lines.join("\n")).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });
});

describe("a skill that is a symlink", () => {
  test("is its own row with the target text and kind=symlink, never followed and with no tree hash; a dangling link prints the same row", async () => {
    // Fails on: the link branch of skillsLines (skills-inventory.ts): a link was `unreadable not a directory`.
    const f = fsOf({ [SK]: { real: { "SKILL.md": md("1") }, linked: null, dangling: null } }, { [`${SK}/linked`]: "/srv/repo/skills/linked", [`${SK}/dangling`]: "/nowhere/x y" });
    const lines = await skillsLines(f, { host: "h", dirs: [SK] });
    expect(lines).toContain(`skills ${SK} skill linked link=/srv/repo/skills/linked kind=symlink`);
    expect(lines).toContain(`skills ${SK} skill dangling link=/nowhere/x\\u{20}y kind=symlink`);
    expect(lines.some((l) => l.includes("unreadable"))).toBe(false);
    expect(lines.some((l) => l.includes(" skill real tree="))).toBe(true);
  });
  test("in --compare a link row differs from a dir row, and a changed target is drift", async () => {
    const rep = async (host: string, f: SkillsFs) => ({ name: host, text: (await skillsLines(f, { host, dirs: [SK] })).join("\n") });
    const dirHost = await rep("host-a", fsOf({ [SK]: { s: { "SKILL.md": md("1") } } }));
    const linkHost = await rep("host-b", fsOf({ [SK]: { s: null } }, { [`${SK}/s`]: "/srv/r/s" }));
    const r1 = skillsDrift([dirHost, linkHost]);
    expect(r1.lines.some((l) => l.startsWith("drift skills .claude/skills/s: host-a tree=") && l.includes("| host-b link=/srv/r/s kind=symlink"))).toBe(true);
    expect(r1.rc).toBe(0);
    const link2 = await rep("host-c", fsOf({ [SK]: { s: null } }, { [`${SK}/s`]: "/srv/r/other" }));
    expect(skillsDrift([linkHost, link2]).lines).toEqual(["drift skills .claude/skills/s: host-b link=/srv/r/s kind=symlink | host-c link=/srv/r/other kind=symlink"]);
    expect(skillsDrift([linkHost, await rep("host-d", fsOf({ [SK]: { s: null } }, { [`${SK}/s`]: "/srv/r/s" }))]).lines).toEqual([]);
  });
});

describe("the real reader (the CLI against a temp tree)", () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const run = (dir: string, ...extra: string[]) => Bun.spawnSync([process.execPath, `${import.meta.dir}/../../src/cli.ts`, "host", "--skills-inventory", "--host", "h", "--dir", dir, ...extra], { timeout: 15000, stdout: "pipe", stderr: "pipe" });
  /** What the program did, for a failed expectation on its output: stdout alone cannot say why it is empty. */
  const why = (p: ReturnType<typeof run>) => `exit=${p.exitCode} signal=${p.signalCode ?? "-"} stderr=${p.stderr.toString()}`;
  const withTree = (fn: (dir: string) => void) => {
    const root = mkdtempSync(`${tmpdir()}/oup-skills-`);
    try {
      mkdirSync(`${root}/s`, { recursive: true });
      writeFileSync(`${root}/s/SKILL.md`, md("1"));
      fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  test("a FIFO inside a skill folder is an unreadable line and the tool returns", () => {
    // Fails on: readTreeAt's refusal of anything that is not a file, folder or link (tree.ts) as used by the real reader: a read of a FIFO with no writer blocks for good.
    withTree((root) => {
      expect(Bun.spawnSync(["mkfifo", `${root}/s/pipe`]).exitCode).toBe(0);
      const p = run(root);
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toMatch(/unreadable s .*not\\u\{20\}a\\u\{20\}file/);
    });
  });
  test("a link is hashed by its target text and never followed out of the folder", () => {
    // Fails on: following links in the tree read (a link to a folder loop or a huge outside file would be read, and the hash would follow the outside bytes).
    const hashOf = (target: string) => {
      let h = "";
      withTree((root) => {
        symlinkSync(target, `${root}/s/out`);
        h = /tree=([0-9a-f]{12})/.exec(run(root).stdout.toString())![1]!;
      });
      return h;
    };
    expect(hashOf("/etc/hosts")).toBe(hashOf("/etc/hosts"));
    expect(hashOf("/etc/hosts")).not.toBe(hashOf("/etc/other"));
    withTree((root) => {
      symlinkSync(root, `${root}/s/loop`); // a link back to the folder that holds it: a loop if followed
      const p = run(root);
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toContain("files=2");
    });
  });
  test("a symlinked skill folder is a link row with its target text, even when the target is a loop", () => {
    withTree((root) => {
      symlinkSync(`${root}/s`, `${root}/alias`);
      symlinkSync("/nowhere/dangling", `${root}/gone`);
      const out = run(root).stdout.toString();
      expect(out).toContain(`skill alias link=${root}/s kind=symlink`.replace(/\//g, "/"));
      expect(out).toContain("skill gone link=/nowhere/dangling kind=symlink");
      expect(out).not.toContain("unreadable");
    });
  });
  test("a skills folder behind a folder with no permission is unreadable (not absent), and a skill folder with mode 000 is an unreadable line", () => {
    // Fails on: the error code test in the real reader's kind (src/cli.ts): any lstat error was `absent`; and the isDir check before the tree read (a mode-000 skill was dropped).
    const { chmodSync } = require("node:fs") as typeof import("node:fs");
    withTree((root) => {
      mkdirSync(`${root}/locked`);
      writeFileSync(`${root}/locked/SKILL.md`, "x");
      chmodSync(`${root}/locked`, 0o000);
      try {
        const p = run(root);
        expect(p.stdout.toString(), why(p)).toMatch(/unreadable locked/);
      } finally {
        chmodSync(`${root}/locked`, 0o755);
      }
      mkdirSync(`${root}/p/skills`, { recursive: true });
      chmodSync(`${root}/p`, 0o000);
      try {
        const p = run(`${root}/p/skills`);
        expect(p.stdout.toString(), why(p)).toContain("unreadable cannot be read");
      } finally {
        chmodSync(`${root}/p`, 0o755);
      }
    });
  });
  test("arguments: --dir repeated, --compare takes only report files", async () => {
    const { parseHostCommand } = await import("../../src/host/cli.ts");
    expect(parseHostCommand(["--skills-inventory", "--dir", "/a", "--dir", "/b", "--host", "h"])).toEqual({ mode: "skills-inventory", dirs: ["/a", "/b"], host: "h", compare: [] });
    expect(() => parseHostCommand(["--skills-inventory", "--compare", "f", "--dir", "/a"])).toThrow(/only report files/);
    expect(() => parseHostCommand(["--skills-inventory", "stray"])).toThrow(/unexpected argument/);
  });
});

describe("the fourth read (the Pilot's Opus read of 4e0d41eb)", () => {
  const hashOf = (lines: string[]) => /tree=([0-9a-f]{12})/.exec(lines.find((l) => l.includes(" skill s "))!)![1]!;
  const sha = (t: string) => new Bun.CryptoHasher("sha256").update(t).digest("hex");
  const rep = async (host: string, f: SkillsFs, dirs = [SK]) => ({ name: host, text: (await skillsLines(f, { host, dirs })).join("\n") });
  test("--compare keeps absent, notskill and an empty existing folder as rows", async () => {
    // Fails on: the `absent` and `notskill` rows of parseReport (plugin-inventory.ts), which were skipped (`continue`): two inputs that differ gave no row and rc 0.
    const withS = await rep("host-a", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    const gone = await rep("host-b", fsOf({}));
    const empty = await rep("host-c", fsOf({ [SK]: {} }));
    expect(empty.text).toContain(`skills ${SK} empty`);
    expect(skillsDrift([gone, empty]).lines).toEqual(["drift skills .claude/skills/: host-b absent | host-c empty"]);
    expect(skillsDrift([withS, gone]).lines).toContain("drift skills .claude/skills/: host-a present | host-b absent");
    const notSkill = await rep("host-d", fsOf({ [SK]: { s: { "x.txt": "y" } } }));
    expect(notSkill.text).toMatch(/notskill s tree=[0-9a-f]{12} files=1/);
    expect(skillsDrift([notSkill, await rep("host-e", fsOf({ [SK]: { other: { "SKILL.md": md() } } }))]).lines).toContain(`drift skills .claude/skills/s: host-d ${/notskill s (tree=\S+ files=1)/.exec(notSkill.text)![0].replace(" s ", " ")} | host-e no row`);
    expect(skillsDrift([withS, notSkill]).lines).toContain(`drift skills .claude/skills/s: host-a ${/tree=\S+ files=1 version=-/.exec(withS.text)![0]} | host-d notskill ${/tree=\S+ files=1/.exec(notSkill.text)![0]}`);
  });
  test("a SKILL.md that is a symlink is a notskill row and compares", async () => {
    const f = fsOf({ [SK]: { s: { "SKILL.md": md() } } });
    const linked = { ...f, tree: (): Tree => ({ ok: true, files: new Map<string, TreeEntry>([[".", { kind: "dir", mode: 0o755 }], ["SKILL.md", { kind: "link", target: "/srv/x/SKILL.md" }]]) }) };
    const a = await rep("host-a", linked);
    expect(a.text).toMatch(/notskill s tree=[0-9a-f]{12} files=1/);
    expect(skillsDrift([a, await rep("host-b", f)]).lines.some((l) => l.includes("host-a notskill tree=") && l.includes("| host-b tree="))).toBe(true);
  });
  test("two trees whose entries only reshuffle the old text format do not print the same tree=", async () => {
    // Fails on: the JSON line per entry in skillTreeHash (skills-inventory.ts): a file name with a newline in it joined two lines of `f - <sha> <path>` into one.
    const c1 = "one";
    const c2 = "two";
    const P = { "SKILL.md": md(), a: c1, b: c2 };
    const Q = { "SKILL.md": md(), [`a\nf - ${sha(c2)} b`]: c1 };
    const mk = (files: Record<string, string>) => skillsLines(fsOf({ [SK]: { s: files } }), { host: "h", dirs: [SK] });
    expect(hashOf(await mk(P))).not.toBe(hashOf(await mk(Q)));
    // a link target with a space: target "t u" at "v" against target "t" at "u v"
    const link = (target: string, rel: string): Tree => ({ ok: true, files: new Map<string, TreeEntry>([[".", { kind: "dir", mode: 0o755 }], ["SKILL.md", file(md())], [rel, { kind: "link", target }]]) });
    const base = fsOf({ [SK]: { s: { "SKILL.md": md() } } });
    const l1 = await skillsLines({ ...base, tree: () => link("t u", "v") }, { host: "h", dirs: [SK] });
    const l2 = await skillsLines({ ...base, tree: () => link("t", "u v") }, { host: "h", dirs: [SK] });
    expect(hashOf(l1)).not.toBe(hashOf(l2));
  });
  test("SKILL.md and the execute bit are part of the hash", async () => {
    const base = fsOf({ [SK]: { s: { "SKILL.md": md() } } });
    const tree = (skill: string, mode: number): Tree => ({ ok: true, files: new Map<string, TreeEntry>([[".", { kind: "dir", mode: 0o755 }], ["SKILL.md", file(skill)], ["run.sh", file("echo", mode)]]) });
    const h = async (skill: string, mode: number) => hashOf(await skillsLines({ ...base, tree: () => tree(skill, mode) }, { host: "h", dirs: [SK] }));
    expect(await h(md("1") + "a", 0o644)).not.toBe(await h(md("1") + "b", 0o644));
    expect(await h(md("1"), 0o644)).not.toBe(await h(md("1"), 0o755));
    expect(await h(md("1"), 0o644)).toBe(await h(md("1"), 0o664)); // other permission bits are not content
  });
  test("two folders ending in the same two steps are an ambiguous-folder line, never merged rows", async () => {
    // Fails on: the label check in skillsLines: /h1/.claude/skills and /h2/.claude/skills shared the row keys `skills .claude/skills/<name>`.
    const A = "/h1/.claude/skills";
    const B = "/h2/.claude/skills";
    const f = fsOf({ [A]: { s: { "SKILL.md": md("1") } }, [B]: { s: { "SKILL.md": md("2") } } });
    const a = await rep("host-a", f, [A, B]);
    expect(a.text).toContain(`skills ${A} unreadable ambiguous folder`);
    expect(a.text).toContain(`skills ${B} unreadable ambiguous folder`);
    expect(a.text).not.toContain(" skill s ");
    expect(skillsDrift([a, await rep("host-b", f)]).rc).toBe(1);
    expect((await rep("host-c", f, [A, A])).text).toContain("ambiguous folder");
  });
  test("`--dir /` and `//` keep the slash", async () => {
    // Fails on: the trailing-slash strip in skillsLines: `/` became the empty name, printed `skills \0 absent`.
    const seen: string[] = [];
    const f = { ...fsOf({}), kind: async (p: string) => (seen.push(p), "absent" as const) };
    const lines = await skillsLines(f, { host: "h", dirs: ["/"] });
    expect(lines).toContain("skills / absent");
    expect((await skillsLines(f, { host: "h", dirs: ["//"] })).includes("skills / absent")).toBe(true);
    expect((await skillsLines(f, { host: "h", dirs: ["/srv/x//"] })).includes("skills /srv/x absent")).toBe(true);
    expect(seen).toEqual(["/", "/", "/srv/x"]);
  });
  test("the report kind is on the host line and each compare refuses the other kind", async () => {
    // Fails on: the kind check in drift (plugin-inventory.ts): two skills reports given to the plugin compare returned rc 0 with no output.
    const s1 = await rep("host-a", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    const s2 = await rep("host-b", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    expect(s1.text.split("\n")[0]).toBe("host host-a kind=skills");
    const p1 = { name: "p1", text: "host host-p kind=plugins\nclaude /x plugin a b c scope=user\nend 1" };
    const pOld = { name: "p2", text: "host host-q\nclaude /x plugin a b c scope=user\nend 1" }; // an older plugins report has no kind
    expect(skillsDrift([s1, s2]).rc).toBe(0);
    const asPlugins = drift([s1, s2]);
    expect(asPlugins.rc).toBe(1);
    expect(asPlugins.lines[0]).toContain("is a skills report, not a plugins report");
    expect(skillsDrift([p1, pOld]).rc).toBe(1);
    expect(drift([p1, pOld]).rc).toBe(0);
    expect(skillsDrift([s1, { name: "old", text: s2.text.replace(" kind=skills", "") }]).rc).toBe(1); // a skills report never goes without its kind
  });
  test("the version: metadata.version only one level down, flow form, a space before the colon, and `unparsed` for forms this reader does not take", async () => {
    // Fails on: the child-indent test and the flow and spaced-colon forms in frontmatterVersion (skills-inventory.ts).
    const v = async (fm: string) => (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": `---\nname: x\n${fm}\n---\n` } } }), { host: "h", dirs: [SK] })).find((l) => l.includes(" skill s "))!.match(/version=(\S+)$/)![1];
    expect(await v("metadata:\n  deps:\n    version: 3")).toBe("-");
    expect(await v("metadata:\n  deps:\n    version: 3\n  version: 5")).toBe("5");
    expect(await v("metadata: {version: 19, author: y}")).toBe("19");
    expect(await v("metadata: { author: y, version: '20' }")).toBe("20");
    expect(await v("version : 17")).toBe("17");
    expect(await v("version: |\n  1.0")).toBe("unparsed");
    expect(await v("version:")).toBe("unparsed");
    expect(await v("version: [1, 2]")).toBe("unparsed");
  });
  test("a format character (U+202E) is escaped in --compare output", () => {
    // Fails on: the \p{Cf} class in pluginDrift's output escape: a right-to-left override reached the terminal raw.
    const r = skillsDrift([{ name: "a", text: "host a kind=skills\nskills /x unreadable p‮q\nend 1" }, { name: "b", text: "host b kind=skills\nskills /x unreadable n​z\nend 1" }]);
    expect(r.lines.join("\n")).not.toMatch(/[‮​]/);
    expect(r.lines.join("\n")).toContain("\\u{202e}");
  });
  test("an unclosed frontmatter of 200 KB of `---\\nx` is read in linear time", async () => {
    // Fails on: the ^ anchor of the frontmatter regex in frontmatterVersion: with it dropped every `---\n` start scans to the end (quadratic).
    // The judgement is the growth of the read's CPU time (growthOnAsync) on inputs built before the timing starts: 4 times the text gives about 4 for a linear
    // read and 16 for a quadratic one; the limit lies between. No number of milliseconds is compared.
    const fsWith = (reps: number) => fsOf({ [SK]: { s: { "SKILL.md": "---\nx".repeat(reps) } } });
    const read = (f: SkillsFs) => skillsLines(f, { host: "h", dirs: [SK] });
    expect(await growthOnAsync(read, fsWith(10_000), fsWith(40_000), { rounds: 3 })).toBeLessThan(linearLimit(4));
    const lines = await read(fsWith(40_000));
    expect(lines.find((l) => l.includes(" skill s "))).toMatch(/version=-$/);
  }, HANG_GUARD_MS);
});

describe("the Pilot's second read (83d6f96)", () => {
  const rep = async (host: string, f: SkillsFs) => ({ name: host, text: (await skillsLines(f, { host, dirs: [SK] })).join("\n") });
  test("a folder of skills with no SKILL.md of its own (Codex's .system) carries its content: a different copy is drift", async () => {
    // Fails on: the tree= on the notskill row (skills-inventory.ts): two different .system folders printed the same bare `notskill .system`.
    const mk = (v: string) => fsOf({ [SK]: { ".system": { "imagegen/SKILL.md": md(v) } } });
    expect(skillsDrift([await rep("host-a", mk("1")), await rep("host-b", mk("2"))]).lines.length).toBe(1);
    expect(skillsDrift([await rep("host-a", mk("1")), await rep("host-b", mk("1"))]).lines).toEqual([]);
  });
  test("a missing skill row says `no row` and only a real folder row says `absent`", async () => {
    // Fails on: the missing-row word for skills in drift (plugin-inventory.ts): both read `absent`.
    const a = await rep("host-a", fsOf({}));
    const b = await rep("host-b", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    const r = skillsDrift([a, b]).lines.join("\n");
    expect(r).toContain("host-a absent | host-b present");
    expect(r).toContain("host-a no row | host-b tree=");
  });
  test("version: no deeper flow key, no quoted text, no trailing comment, comments in metadata, `-` is unparsed", async () => {
    // Fails on: splitFlow, the comment strip and the comment-line skip in frontmatterVersion.
    const v = async (fm: string) => (await skillsLines(fsOf({ [SK]: { s: { "SKILL.md": `---\nname: x\n${fm}\n---\n` } } }), { host: "h", dirs: [SK] })).find((l) => l.includes(" skill s "))!.match(/version=(\S+)$/)![1];
    expect(await v("metadata: {deps: {a: 1, version: 2}}")).toBe("-");
    expect(await v('metadata: {note: "x, version: 9"}')).toBe("-");
    expect(await v("version: 1.0 # old")).toBe("1.0");
    expect(await v("metadata: # c\n  version: 3")).toBe("3");
    expect(await v("metadata:\n# c\n  version: 4")).toBe("4");
    expect(await v("version: -")).toBe("unparsed");
  });
});

describe("the fourth read, against a real temp tree", () => {
  const fsx = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, `${import.meta.dir}/../../src/cli.ts`, "host", "--skills-inventory", ...args], { timeout: 30000, stdout: "pipe", stderr: "pipe" });
  const tmp = () => fsx.mkdtempSync(`${tmpdir()}/oup-skills4-`);
  test("dot folders and a FIFO at the top of a skills folder are rows", () => {
    const root = tmp();
    try {
      fsx.mkdirSync(`${root}/.system`);
      fsx.writeFileSync(`${root}/.system/SKILL.md`, md("7"));
      fsx.writeFileSync(`${root}/loose.txt`, "x");
      expect(Bun.spawnSync(["mkfifo", `${root}/pipe`]).exitCode).toBe(0);
      const out = cli("--host", "h", "--dir", root).stdout.toString();
      expect(out).toMatch(/skill \.system tree=[0-9a-f]{12} files=1 version=7/);
      expect(out).toContain(`skills ${root} notskill loose.txt`);
      expect(out).toContain(`skills ${root} notskill pipe`);
    } finally {
      fsx.rmSync(root, { recursive: true, force: true });
    }
  });
  test("a .in_use folder in a skill is part of the hash", () => {
    // Fails on: reading the tree with side "candidate" (skills-fs.ts): side "installed" left a pid-file .in_use folder out of the hash.
    const hash = (extra: string) => {
      const root = tmp();
      try {
        fsx.mkdirSync(`${root}/s/.in_use`, { recursive: true });
        fsx.writeFileSync(`${root}/s/SKILL.md`, md("1"));
        fsx.writeFileSync(`${root}/s/.in_use/${extra}`, `{"pid": ${extra}, "procStart": "x"}`);
        return /tree=([0-9a-f]{12}) files=2/.exec(cli("--host", "h", "--dir", root).stdout.toString())![1];
      } finally {
        fsx.rmSync(root, { recursive: true, force: true });
      }
    };
    expect(hash("1234")).not.toBe(hash("4321"));
  });
  test("a skill over the real file cap or the real byte cap is an unreadable line", () => {
    // Fails on: TREE_MAX_FILES and TREE_MAX_BYTES in tree.ts, as read through the CLI.
    const { TREE_MAX_FILES, TREE_MAX_BYTES } = require("../../src/apply/tree.ts") as typeof import("../../src/apply/tree.ts");
    const root = tmp();
    try {
      fsx.mkdirSync(`${root}/many`);
      fsx.writeFileSync(`${root}/many/SKILL.md`, md());
      for (let i = 0; i < TREE_MAX_FILES + 1; i++) fsx.writeFileSync(`${root}/many/f${i}`, "");
      fsx.mkdirSync(`${root}/big`);
      fsx.writeFileSync(`${root}/big/SKILL.md`, md());
      fsx.writeFileSync(`${root}/big/blob`, "");
      fsx.truncateSync(`${root}/big/blob`, TREE_MAX_BYTES + 1); // sparse: the size check comes before the read
      const out = cli("--host", "h", "--dir", root).stdout.toString();
      expect(out).toContain(`skills ${root} unreadable many more\\u{20}than\\u{20}${TREE_MAX_FILES}`);
      expect(out).toContain(`skills ${root} unreadable big more\\u{20}than`);
    } finally {
      fsx.rmSync(root, { recursive: true, force: true });
    }
  });
  test("a FIFO given as a --compare report is unreadable (rc 1) and the tool returns", () => {
    // Fails on: the regular-file check of readReportFile (skills-fs.ts): the read of a FIFO with no writer blocks for good (the run times out, status null).
    const root = tmp();
    try {
      const good = `${root}/a.txt`;
      fsx.writeFileSync(good, "host a kind=skills\nend 0\n");
      expect(Bun.spawnSync(["mkfifo", `${root}/b.txt`]).exitCode).toBe(0);
      const p = Bun.spawnSync([process.execPath, `${import.meta.dir}/../../src/cli.ts`, "host", "--skills-inventory", "--compare", good, `${root}/b.txt`], { timeout: 15000, stdout: "pipe", stderr: "pipe" });
      expect(p.exitCode).toBe(1);
      expect(p.stdout.toString()).toContain("no host line");
    } finally {
      fsx.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the Pilot's third read (fa679fb0)", () => {
  const fsx = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, `${import.meta.dir}/../../src/cli.ts`, "host", "--skills-inventory", ...args], { timeout: 60000, stdout: "pipe", stderr: "pipe" });
  const tmp = () => fsx.mkdtempSync(`${tmpdir()}/oup-skills5-`);
  const rep = async (host: string, f: SkillsFs) => ({ name: host, text: (await skillsLines(f, { host, dirs: [SK] })).join("\n") });
  test("link targets that are not valid UTF-8 are told apart: a top-level link row and a link inside a skill", () => {
    // Fails on: reading link targets as bytes (tree.ts raw, skills-fs.ts link, targetWord/hex in skills-inventory.ts): 0xff and 0xfe both became U+FFFD.
    const run = (byte: number) => {
      const root = tmp();
      try {
        fsx.mkdirSync(`${root}/s`);
        fsx.writeFileSync(`${root}/s/SKILL.md`, md("1"));
        fsx.symlinkSync(Buffer.from([0x61, byte]), `${root}/s/inner`);
        fsx.symlinkSync(Buffer.from([byte]), `${root}/t`);
        return cli("--host", "h", "--dir", root).stdout.toString().replaceAll(root, "R");
      } finally {
        fsx.rmSync(root, { recursive: true, force: true });
      }
    };
    const a = run(0xff);
    const b = run(0xfe);
    expect(a).toContain("skills R skill t link=\\xff kind=symlink");
    expect(b).toContain("skills R skill t link=\\xfe kind=symlink");
    expect(/tree=([0-9a-f]{12})/.exec(a)![1]).not.toBe(/tree=([0-9a-f]{12})/.exec(b)![1]);
  });
  test("a real backslash-x-ff in a target never prints like the byte 0xff", async () => {
    const f = (target: string | Uint8Array) => ({ ...fsOf({ [SK]: { s: null } }), link: async (p: string) => (p === `${SK}/s` ? target : undefined) });
    const bytes = (await skillsLines(f(new Uint8Array([0xff])), { host: "h", dirs: [SK] })).find((l) => l.includes("link="))!;
    const text = (await skillsLines(f("\\xff"), { host: "h", dirs: [SK] })).find((l) => l.includes("link="))!;
    expect(bytes).not.toBe(text);
    expect(bytes).toContain("link=\\xff ");
    expect(text).toContain("link=\\\\xff ");
    const mixed = (await skillsLines(f(new TextEncoder().encode("é\u{1F600}/x y")), { host: "h", dirs: [SK] })).find((l) => l.includes("link="))!;
    expect(mixed).toContain("link=é\u{1F600}/x\\u{20}y ");
  });
  test("a repeated row, or two folders with the same label, in one report is unreadable", async () => {
    // Fails on: the repeated-row and label checks in parseReport (plugin-inventory.ts).
    const base = (await rep("host-a", fsOf({ [SK]: { s: { "SKILL.md": md() } } }))).text.split("\n");
    const other = await rep("host-b", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    const dup = [base[0], base[1], base[1], "end 2"].join("\n");
    expect(skillsDrift([{ name: "a", text: dup }, other]).rc).toBe(1);
    const second = base[1]!.replace("/srv/a/", "/srv/z/");
    expect(skillsDrift([{ name: "a", text: [base[0], base[1], second, "end 2"].join("\n") }, other]).rc).toBe(1);
    expect(skillsDrift([{ name: "a", text: [base[0], `skills /srv/a/.claude/skills absent`, `skills /srv/a/.claude/skills absent`, "end 2"].join("\n") }, other]).rc).toBe(1);
  });
  test("a plugin report with skills rows, a skills report with plugin rows, and a skill row without its tree=/files=/version= prefixes are unreadable", async () => {
    // Fails on: the other-kind rows check in drift and the prefix test of the 7-word skill row (plugin-inventory.ts).
    const s = await rep("host-a", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    const kindless = { name: "p", text: s.text.replace(" kind=skills", "") };
    expect(drift([kindless, { name: "q", text: "host q\nend 0" }]).rc).toBe(1);
    expect(skillsDrift([s, { name: "r", text: "host r kind=skills\nclaude /x plugin a b c scope=user\nend 1" }]).rc).toBe(1);
    const odd = { name: "o", text: s.text.replace("tree=", "x=").replace("host host-a", "host host-o") };
    expect(skillsDrift([s, odd]).rc).toBe(1);
  });
  test("the tree hash format is JSON lines joined by a newline, sorted by path", async () => {
    // Fails on: the framing of skillTreeHash (a space-joined or unframed text would hash differently).
    const sha = (t: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(t).digest("hex");
    const skill = md("1");
    const lines = [JSON.stringify(["f", "-", sha(skill), "SKILL.md"]), JSON.stringify(["l", Buffer.from("t").toString("hex"), "ln"]), JSON.stringify(["f", "x", sha("echo"), "run.sh"])].join("\n");
    const tree: Tree = { ok: true, files: new Map<string, TreeEntry>([[".", { kind: "dir", mode: 0o755 }], ["ln", { kind: "link", target: "t" }], ["run.sh", file("echo", 0o755)], ["SKILL.md", file(skill)]]) };
    const l = await skillsLines({ ...fsOf({ [SK]: { s: { "SKILL.md": skill } } }), tree: () => tree }, { host: "h", dirs: [SK] });
    expect(l.find((x) => x.includes(" skill s "))).toContain(`tree=${sha(lines).slice(0, 12)} `);
  });
  test("a bare `notskill <name>` row (a plain file) compares", async () => {
    // Fails on: the bare notskill branch of parseReport (plugin-inventory.ts).
    const a = await rep("host-a", fsOf({ [SK]: { s: { "SKILL.md": md() }, loose: null } }));
    const b = await rep("host-b", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
    expect(skillsDrift([a, b]).lines).toEqual(["drift skills .claude/skills/loose: host-a notskill | host-b no row"]);
  });
  test("the real caps: the byte cap is 64 MiB (cap is read, cap+1 is not) and 5000 entries is the file cap", () => {
    // Fails on: TREE_MAX_BYTES (`>` vs `>=`, the value) and TREE_MAX_FILES (`>=`) in tree.ts, as read through the CLI.
    const { TREE_MAX_FILES, TREE_MAX_BYTES } = require("../../src/apply/tree.ts") as typeof import("../../src/apply/tree.ts");
    expect(TREE_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(TREE_MAX_FILES).toBe(5000);
    const root = tmp();
    try {
      for (const [name, size] of [["atcap", TREE_MAX_BYTES - md().length], ["overcap", TREE_MAX_BYTES - md().length + 1]] as const) {
        fsx.mkdirSync(`${root}/${name}`);
        fsx.writeFileSync(`${root}/${name}/SKILL.md`, md());
        fsx.writeFileSync(`${root}/${name}/blob`, "");
        fsx.truncateSync(`${root}/${name}/blob`, size);
      }
      // the entry count includes the folder itself: 4999 files read, 5000 do not
      for (const [name, n] of [["f4999", TREE_MAX_FILES - 1], ["f5000", TREE_MAX_FILES]] as const) {
        fsx.mkdirSync(`${root}/${name}`);
        fsx.writeFileSync(`${root}/${name}/SKILL.md`, md());
        for (let i = 1; i < n; i++) fsx.writeFileSync(`${root}/${name}/f${i}`, "");
      }
      const out = cli("--host", "h", "--dir", root).stdout.toString();
      expect(out).toMatch(/skill atcap tree=/);
      expect(out).toMatch(/unreadable overcap more/);
      expect(out).toMatch(/skill f4999 tree=\S+ files=4999 /);
      expect(out).toMatch(/unreadable f5000 more/);
    } finally {
      fsx.rmSync(root, { recursive: true, force: true });
    }
  });
  test("a skills folder that lists but cannot be searched (mode 444) has each entry as an unreadable line, not a plain file", () => {
    // Fails on: the error branch of realSkillsFs.isDir (skills-fs.ts): it answered `not a folder`, so the skill was a bare notskill row.
    const root = tmp();
    try {
      fsx.mkdirSync(`${root}/s`);
      fsx.writeFileSync(`${root}/s/SKILL.md`, md());
      fsx.chmodSync(root, 0o444);
      const out = cli("--host", "h", "--dir", root).stdout.toString();
      expect(out).toMatch(/unreadable s .*EACCES/);
    } finally {
      fsx.chmodSync(root, 0o755);
      fsx.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the Pilot's fourth read (e9019309)", () => {
  const fsx = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, `${import.meta.dir}/../../src/cli.ts`, "host", "--skills-inventory", ...args], { timeout: 60000, stdout: "pipe", stderr: "pipe" });
  const rep = async (host: string, f: SkillsFs) => ({ name: host, text: (await skillsLines(f, { host, dirs: [SK] })).join("\n") });
  const good = () => rep("host-g", fsOf({ [SK]: { s: { "SKILL.md": md() } } }));
  test("a bare `skills`, `plugin`, `claude` or `codex` line is an unreadable line (rc 1), never a crash, in both compares", async () => {
    // Fails on: the w[1] guard in parseReport (plugin-inventory.ts): `skills` alone threw `dir.split` of undefined (rc 2, no line).
    for (const bare of ["skills", "plugin", "claude", "codex", "skills /x"]) {
      const bad = { name: "bad", text: `host host-b kind=skills\n${bare}\nend 1` };
      const s = skillsDrift([await good(), bad]);
      expect(s.rc, bare).toBe(1);
      expect(s.lines.some((l) => l.startsWith("unreadable host-b an unrecognized line")), bare).toBe(true);
      const p = drift([{ name: "p", text: "host host-p\nend 0" }, { name: "bad", text: `host host-b\n${bare}\nend 1` }]);
      expect(p.rc, bare).toBe(1);
      expect(p.lines.some((l) => l.startsWith("unreadable host-b an unrecognized line")), bare).toBe(true);
    }
  });
  test("each prefix of the skill row is checked on its own (tree=, files=, version=)", async () => {
    // Fails on: any one of the three startsWith tests of the 7-word skill row in parseReport.
    const g = await good();
    for (const [from, to] of [["tree=", "x="], ["files=", "x="], ["version=", "x="]] as const) {
      const odd = { name: "o", text: g.text.replace("host host-g", "host host-o").replace(new RegExp(`(\\S+ )?${from}`).exec(g.text)![0].trim(), (m) => m.replace(from, to)) };
      expect(skillsDrift([g, odd]).rc, from).toBe(1);
    }
  });
  test("a `skill x` row and a `notskill x` row in one report are a repeated row", async () => {
    // Fails on: the row key without the row kind (parseReport): `skill x` and `notskill x` are the same entry.
    const g = (await good()).text.split("\n");
    const text = [g[0], g[1], g[1]!.replace(/ skill s tree=\S+ files=\d+ version=\S+/, " notskill s"), "end 2"].join("\n");
    const r = skillsDrift([{ name: "a", text }, await rep("host-b", fsOf({ [SK]: {} }))]);
    expect(r.rc).toBe(1);
    expect(r.lines.some((l) => l.includes("a repeated row"))).toBe(true);
  });
  test("a folder that is `empty` or `absent` next to rows of its own is a contradiction (unreadable)", async () => {
    // Fails on: the dirState check in parseReport.
    const g = (await good()).text.split("\n");
    const other = await rep("host-b", fsOf({ [SK]: {} }));
    for (const word of ["empty", "absent"]) {
      const text = [g[0], g[1], `skills ${SK} ${word}`, "end 2"].join("\n");
      expect(skillsDrift([{ name: "a", text }, other]).lines.some((l) => l.includes(`both ${word} and rows`) || l.includes(`both rows and ${word}`)), word).toBe(true);
    }
  });
  test("a link target of the BOM bytes prints as the format character, not as the empty value", async () => {
    // Fails on: ignoreBOM in targetWord: the strict decoder dropped a leading U+FEFF and the target printed \0.
    const f = { ...fsOf({ [SK]: { s: null } }), link: async (p: string) => (p === `${SK}/s` ? new Uint8Array([0xef, 0xbb, 0xbf]) : undefined) };
    const line = (await skillsLines(f, { host: "h", dirs: [SK] })).find((l) => l.includes("link="))!;
    expect(line).toContain("link=\\u{feff} ");
  });
  test("the file cap holds in the directory branch and in the link branch of the tree read", () => {
    // Fails on: `files.size >= TREE_MAX_FILES` in the directory branch and in the link branch of readTreeAt (tree.ts): the last entry is a folder or a link and makes 5000 entries.
    const { TREE_MAX_FILES } = require("../../src/apply/tree.ts") as typeof import("../../src/apply/tree.ts");
    const root = fsx.mkdtempSync(`${tmpdir()}/oup-skills6-`);
    try {
      for (const [name, last] of [["dirlast", "dir"], ["linklast", "link"], ["dirok", "dir"], ["linkok", "link"]] as const) {
        const n = name.endsWith("ok") ? TREE_MAX_FILES - 2 : TREE_MAX_FILES - 1; // entries before the last one
        fsx.mkdirSync(`${root}/${name}`);
        fsx.writeFileSync(`${root}/${name}/SKILL.md`, md());
        for (let i = 1; i < n; i++) fsx.writeFileSync(`${root}/${name}/f${i}`, "");
        if (last === "dir") fsx.mkdirSync(`${root}/${name}/zz`);
        else fsx.symlinkSync("/srv/x", `${root}/${name}/zz`);
      }
      const out = cli("--host", "h", "--dir", root).stdout.toString();
      expect(out).toMatch(/unreadable dirlast more/);
      expect(out).toMatch(/unreadable linklast more/);
      expect(out).toMatch(/skill dirok tree=/);
      expect(out).toMatch(/skill linkok tree=/);
    } finally {
      fsx.rmSync(root, { recursive: true, force: true });
    }
  });
});
