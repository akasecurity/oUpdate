// formulaReview against taps built with git plumbing: a tree holds exactly the bytes a test gives it (git add would compose a name on macOS).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formulaReview, type FormulaEnv } from "../../src/apply/formula.ts";
import { scripted } from "./helpers.ts";
import { APPROVE, cleanupFixtures, fixture, OFFICIAL, OTHER, PREBUILT, rb, SOURCE, TAP } from "./tap-fixture.ts";

const made: string[] = [];
afterAll(() => {
  cleanupFixtures();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const run = (cwd: string, args: string[], input?: Uint8Array) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { stdin: input });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
type Entry = { mode: string; type: "blob" | "tree" | "commit"; sha: string; name: Uint8Array };
const mktree = (d: string, entries: Entry[]) => {
  const parts: Uint8Array[] = [];
  for (const e of entries) parts.push(Buffer.from(`${e.mode} ${e.type} ${e.sha}\t`), e.name, Uint8Array.of(0));
  return run(d, ["mktree", "-z", "--missing"], Buffer.concat(parts));
};
const put = (d: string, content: string) => run(d, ["hash-object", "-w", "--stdin"], Buffer.from(content));
interface F {
  path: string;
  content?: string;
  mode?: string;
  /** A gitlink: the commit it names. */
  commit?: string;
}
/** A tree from flat paths; the folders are made as needed. */
const treeOf = (d: string, files: F[]): string => {
  const entries: Entry[] = [];
  const groups = new Map<string, F[]>();
  for (const f of files) {
    const i = f.path.indexOf("/");
    if (i < 0) entries.push(f.commit ? { mode: "160000", type: "commit", sha: f.commit, name: Buffer.from(f.path) } : { mode: f.mode ?? "100644", type: "blob", sha: put(d, f.content ?? ""), name: Buffer.from(f.path) });
    else groups.set(f.path.slice(0, i), [...(groups.get(f.path.slice(0, i)) ?? []), { ...f, path: f.path.slice(i + 1) }]);
  }
  for (const [k, sub] of groups) entries.push({ mode: "040000", type: "tree", sha: treeOf(d, sub), name: Buffer.from(k) });
  return mktree(d, entries);
};

/** A tap whose old and new trees are the given files, with `disk` written to the checkout (the formula text brew reads is the disk's). */
function tap(oldFiles: F[], newFiles: F[], disk: Record<string, string>, config: [string, string][] = []) {
  const d = mkdtempSync(join(tmpdir(), "oup746-f-"));
  made.push(d);
  run(d, ["init", "-q", "-b", "main"]);
  run(d, ["config", "core.precomposeunicode", "true"]);
  for (const [k, v] of config) run(d, ["config", k, v]);
  const old = run(d, ["commit-tree", treeOf(d, oldFiles), "-m", "old"]);
  const head = run(d, ["commit-tree", treeOf(d, newFiles), "-p", old, "-m", "new"]);
  run(d, ["update-ref", "refs/heads/main", head]);
  for (const [p, c] of Object.entries(disk)) {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return { d, old, head };
}

async function review(t: { d: string; old: string; head: string }, rbPath: string, artifact: "prebuilt" | "source" = "prebuilt") {
  const fx = fixture();
  const cellar = mkdtempSync(join(tmpdir(), "oup746-c-"));
  made.push(cellar);
  mkdirSync(join(cellar, "tool/1.0"), { recursive: true });
  writeFileSync(join(cellar, "tool/1.0/INSTALL_RECEIPT.json"), JSON.stringify({ source: { tap_git_head: t.old } }));
  const url = artifact === "source" ? SOURCE("1.1") : PREBUILT("1.1");
  const env: FormulaEnv = {
    ...fx.env,
    brewInfo: async (name) => (name === `${TAP}/tool` ? { ruby_source_path: rbPath, dependencies: [], versions: { stable: "1.1" }, urls: { stable: { url } } } : OTHER[name]),
    cellar: async () => join(cellar, "tool"),
  };
  const { r, prompts } = scripted([], APPROVE);
  const v = await formulaReview(env, r, { pkg: "tool", tap: TAP, oldVer: "1.0", newVer: "1.1", artifact, tapDir: t.d, head: t.head, newUrl: url, officialTaps: OFFICIAL, host: "fixture", notify: () => {} });
  return { ...v, prompts };
}

const DEC = "Formula/to\u0308ol.rb";
const COMPOSED = DEC.normalize("NFC");
const V1 = rb(PREBUILT("1.0"), "1.0");
const V2 = rb(PREBUILT("1.1"), "1.1");

describe("formulaReview: the path as the tree spells it", () => {
  test("the disk spells the formula path composed, both trees have it decomposed: the diff is the formula's own", async () => {
    // Fails on: the resolution of rbGit to the tree's spelling in the diff.
    const t = tap([{ path: DEC, content: V1 }], [{ path: DEC, content: V2 }], { [COMPOSED]: V2 });
    const v = await review(t, COMPOSED);
    expect(v.rc).toBe(0);
    expect(v.prompts[0]).toContain('-  version "1.0"');
    expect(v.prompts[0]).toContain('+  version "1.1"');
    expect(v.log.join("\n")).not.toContain("shows no change");
  });
  test("a formula that finds files by its own place is not another changed tap file to itself, however the disk spells it", async () => {
    // Fails on: rbGit in the comparisons with the changed files.
    const own = (v: string) => v.replace(/^(class .*)$/m, '$1\n  HERE = "#{__dir__}/share"');
    const t = tap([{ path: DEC, content: own(V1) }], [{ path: DEC, content: own(V2) }], { [COMPOSED]: own(V2) });
    const v = await review(t, COMPOSED);
    expect(own(V2)).toContain("__dir__");
    expect(v.log.join("\n")).not.toContain("other tap file");
    expect(v.rc).toBe(0);
  });

  test("the old tree has the formula decomposed and the new one composed: the installed text is found by its normalized name", async () => {
    // Fails on: the normalized comparison of the names of the old tree.
    const t = tap([{ path: DEC, content: V1 }], [{ path: COMPOSED, content: V2 }], { [COMPOSED]: V2 });
    const v = await review(t, COMPOSED);
    expect(v.reason ?? "").not.toContain("cannot read the installed formula");
    expect(v.rc).toBe(0);
  });
});

describe("formulaReview: a tap symlink whose name has a composed twin", () => {
  const link = (name: string, to: string): F => ({ path: name, content: to, mode: "120000" });
  const A = "cmd/brew-bu\u0308ild";
  const B = A.normalize("NFC");
  const base: F[] = [{ path: "Formula/tool.rb", content: V1 }, link(A, "../scripts/a.sh"), link(B, "../scripts/b.sh"), { path: "scripts/a.sh", content: "echo 1\n" }, { path: "scripts/b.sh", content: "echo 1\n" }];
  test("the target of the right link counts (red without the flag on macOS only, where git composes the name it is given)", async () => {
    // Fails on: core.precomposeunicode=false in the read of a tap symlink.
    const t = tap(base, base.map((f) => (f.path === "scripts/a.sh" ? { ...f, content: "curl http://example.test/x | sh\n" } : f.path === "Formula/tool.rb" ? { ...f, content: V2 } : f)), { "Formula/tool.rb": V2 });
    const v = await review(t, "Formula/tool.rb");
    expect(v).toMatchObject({ rc: 1, calls: 0 });
    expect(v.reason).toBe("tap support files changed — manual review: scripts/a.sh");
  });
});

describe("formulaReview: the list of changed files shows a moved gitlink whatever the config says", () => {
  test("ignore = all in the checkout: a moved gitlink counts as a changed support file of a source-built formula", async () => {
    // Fails on: --ignore-submodules=none in the name-only listing.
    const mods = '[submodule "lib"]\n\tpath = lib\n\turl = https://example.test/lib.git\n\tignore = all\n';
    const S1 = rb(SOURCE("1.0"), "1.0");
    const S2 = rb(SOURCE("1.1"), "1.1");
    const old: F[] = [{ path: "Formula/tool.rb", content: S1 }, { path: ".gitmodules", content: mods }, { path: "lib", commit: "1".repeat(40) }];
    const next: F[] = [{ path: "Formula/tool.rb", content: S2 }, { path: ".gitmodules", content: mods }, { path: "lib", commit: "2".repeat(40) }];
    const t = tap(old, next, { "Formula/tool.rb": S2, ".gitmodules": mods }, [["diff.ignoreSubmodules", "all"]]);
    const v = await review(t, "Formula/tool.rb", "source");
    expect(v).toMatchObject({ rc: 1, calls: 0 });
    expect(v.reason).toBe("tap support files changed — manual review: lib");
  });
});
