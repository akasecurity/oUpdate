import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OS_CONF, OS_OWNER, OS_SUDOERS, osGrantFiles } from "../../src/apply/osupdate-grant.ts";
import { OS_HELPER } from "../../src/apply/osupdate.ts";
import { osUpdateGrantMain } from "../../src/host/cli.ts";

const HELPER = readFileSync(join(import.meta.dir, "..", "..", "scripts", "os-update"), "utf8");
const L = "macOS Example 27.2.1-24Z99";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const byPath = (f: ReturnType<typeof osGrantFiles>, p: string) => f.find((x) => x.path === p)!;

describe("osGrantFiles", () => {
  test("the sudoers file holds one exact install command per label and nothing else (no authrestart line): no wildcard, spaces escaped", () => {
    // Fails on: sudoers in osGrantFiles (osupdate-grant.ts): a wildcard, an unescaped space or an extra command (an authrestart row included) in the grant.
    const f = osGrantFiles([L, "macOS Other 28.0-1"], { user: "ops", owner: "vol", helper: HELPER });
    expect(byPath(f, `${OS_SUDOERS}.new`).text).toBe(
      `Defaults!${OS_HELPER} !log_input, !log_output\nops ALL=(root) NOPASSWD: ${OS_HELPER} install macOS\\ Example\\ 27.2.1-24Z99, ${OS_HELPER} install macOS\\ Other\\ 28.0-1\n`,
    );
    expect(byPath(f, `${OS_SUDOERS}.new`).text).not.toMatch(/[*?]|reboot|shutdown|authrestart|ALL=\(ALL\)/);
  });
  test("the allow-list is the labels, one per line, and the helper is the script as read", () => {
    // Fails on: conf and helper in osGrantFiles (osupdate-grant.ts): a label missing from the allow-list, or a helper that is not the file read.
    const f = osGrantFiles([L, L, "b 1.0"], { user: "ops", owner: "vol", helper: HELPER });
    expect(byPath(f, OS_CONF).text).toBe(`${L}\nb 1.0\n`);
    expect(byPath(f, OS_HELPER).text).toBe(HELPER);
    expect(f.map((x) => x.sha256)).toEqual(f.map((x) => sha(x.text)));
  });
  test("the install script pins one hash over the four files, checks root ownership first and moves the grant last", () => {
    // Fails on: the script lines in osGrantFiles (osupdate-grant.ts): a hash that does not match what is installed, or a grant that goes live before the checks.
    const f = osGrantFiles([L], { user: "ops", owner: "vol", helper: HELPER });
    const script = byPath(f, "install script").text;
    const listing = [[OS_CONF, byPath(f, OS_CONF).text], [OS_OWNER, byPath(f, OS_OWNER).text], [OS_HELPER, HELPER], [`${OS_SUDOERS}.new`, byPath(f, `${OS_SUDOERS}.new`).text]].map(([p, t]) => `${sha(t!)}  ${p}\n`).join("");
    expect(script).toContain(sha(listing));
    const lines = script.trim().split("\n");
    expect(lines.findIndex((l) => l.includes("-user root"))).toBeLessThan(lines.findIndex((l) => l.includes("shasum")));
    expect(lines.findIndex((l) => l.includes("visudo"))).toBeLessThan(lines.findIndex((l) => l.startsWith("/bin/mv")));
    expect(lines.at(-1)).toBe(`/bin/mv $N ${OS_SUDOERS}`);
    expect(lines).toContain(`N=${OS_SUDOERS}.new`);
    expect(script).not.toMatch(/softwareupdate|fdesetup|reboot|shutdown/);
  });
  test("the owner file is the volume owner's name on one line, in the allow-list's folder, pinned and root-checked like the allow-list", () => {
    // Fails on: the owner file of osGrantFiles (osupdate-grant.ts): the install would run as the wrong account, or the file would not be pinned or checked.
    const f = osGrantFiles([L, "Command Line Tools for Xcode 27.3-27.3"], { user: "ops", owner: "vol", helper: HELPER });
    expect(OS_OWNER).toBe("/private/etc/os-update.owner");
    expect(byPath(f, OS_OWNER).text).toBe("vol\n");
    expect(byPath(f, OS_CONF).text).toBe(`${L}\nCommand Line Tools for Xcode 27.3-27.3\n`);
    const script = byPath(f, "install script").text;
    expect(script).toContain(`O=${OS_OWNER}`);
    expect(script).toMatch(/for p in \$C \$O \$H \$N /);
    expect(script).toContain("shasum -a 256 $C $O $H $N");
    // The helper runs (755); the allow-list and the owner file are data (644).
    expect(script).toContain("/bin/chmod 755 $H\n");
    expect(script).toContain("/bin/chmod 644 $C $O\n");
    expect(script).not.toMatch(/chmod 7\d\d[^\n]*\$[CO]\b/);
    // The sudoers file names no owner and no password: it only allows the helper's install row per label.
    expect(byPath(f, `${OS_SUDOERS}.new`).text).not.toContain("vol");
    expect(byPath(f, `${OS_SUDOERS}.new`).text).toContain("install Command\\ Line\\ Tools\\ for\\ Xcode\\ 27.3-27.3");
  });
  test.each(["", "Root", "a b", "x;id", "-root", "a\nb"])("owner %j is refused", (owner) => {
    // Fails on: the owner check at the top of osGrantFiles (osupdate-grant.ts): an owner name that could be read as anything but one account name was accepted.
    expect(() => osGrantFiles([L], { user: "ops", owner, helper: HELPER })).toThrow("owner");
  });
  test("the ownership check follows no symlink, covers the helper's directory and its parent, and names the path and the reason when it refuses", () => {
    // Fails on: the check lines in osGrantFiles (osupdate-grant.ts): a symlinked helper or a writable parent directory passed, or a refusal said nothing.
    const script = byPath(osGrantFiles([L], { user: "ops", owner: "vol", helper: HELPER }), "install script").text;
    const lines = script.split("\n");
    const loop = lines.find((l) => l.startsWith("for p in "))!;
    expect(script).not.toContain("find -L");
    expect(loop).toContain("/usr/local/sbin /usr/local; do");
    const body = lines[lines.indexOf(loop) + 1]!;
    expect(body).toContain("! -type l");
    expect(body).toContain("-user root ! -perm -g+w ! -perm -o+w");
    expect(body).toContain('"os-update-grant: $p is a symlink, not owned by root, or writable by its group or others"');
    expect(body).toContain("exit 3");
  });
  test.each([
    [[], "ops", "no update labels"],
    [[L], "Root", "lower-case account name"],
    [[L], "a b", "lower-case account name"],
    [[L], "ALL", "lower-case account name"],
    [["a;b"], "ops", "may hold only"],
    [["$(id)"], "ops", "may hold only"],
    [["-i x"], "ops", "may hold only"],
    [["a\nb"], "ops", "may hold only"],
    [["a,b"], "ops", "may hold only"],
    [Array.from({ length: 9 }, (_, i) => `L ${i}.0`), "ops", "at most 8"],
  ] as [string[], string, string][])("%j for %s is refused: %s", (labels, user, why) => {
    // Fails on: the checks at the top of osGrantFiles (osupdate-grant.ts): a label or an account that could change the sudoers line was accepted.
    expect(() => osGrantFiles(labels, { user, owner: "vol", helper: HELPER })).toThrow(why);
  });
});

describe("oupdate os-update-grant", () => {
  const run = async (osUpdate: unknown, extra: string[] = []) => {
    const d = mkdtempSync(join(tmpdir(), "oupdate-osgrant-"));
    try {
      const cfg = join(d, "c.json");
      writeFileSync(cfg, JSON.stringify({ apply: { stateDir: "/state.test", osUpdate } }));
      let out = "";
      const rc = await osUpdateGrantMain(["--config", cfg, ...extra], { out: (t) => void (out += t) });
      return { rc, out };
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };
  test("prints the files for the labels of allowLabels and of the go-aheads, as the configured user", async () => {
    // Fails on: osUpdateGrantMain (host/cli.ts): the labels of a go-ahead or the configured user were left out.
    const go = { host: "hosta", ref: "r", by: "b", date: "2026-12-16", expires: "2027-01-15", labels: ["macOS Other 28.0-1"] };
    const r = await run({ allowLabels: [L], authrestartUser: "ops", volumeOwner: "vol", go: [go] });
    expect(r.rc).toBe(0);
    expect(r.out).toContain(`=== ${OS_CONF}  sha256 `);
    expect(r.out).toContain(`ops ALL=(root) NOPASSWD: ${OS_HELPER} install macOS\\ Example\\ 27.2.1-24Z99, ${OS_HELPER} install macOS\\ Other\\ 28.0-1\n`);
    expect(r.out).not.toContain(`${OS_HELPER} authrestart`);
    expect(r.out).toContain(`=== ${OS_OWNER}  sha256 `);
    const named = await run({ allowLabels: [L], authrestartUser: "ops", volumeOwner: "vol" }, ["--user", "admin"]);
    expect(named.out).toContain("admin ALL=(root) NOPASSWD:");
  });
  test("no label named: an error that says where to name them, nothing printed", async () => {
    // Fails on: the labels check (osupdate-grant.ts): a grant with no label printed a sudoers file for nothing.
    await expect(run({ authrestartUser: "ops", volumeOwner: "vol" })).rejects.toThrow("no update labels to grant");
    await expect(run({ allowLabels: [L], authrestartUser: "ops" })).rejects.toThrow("osUpdate.volumeOwner");
  });
});
