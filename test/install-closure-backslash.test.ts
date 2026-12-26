import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { prepass, type FileMap } from "../src/prepass.ts";
import { HANG_GUARD_MS, growthOn, linearLimit } from "./machine-speed.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.some((s) => s.kind === "install-script");

// A backslash outside quotes is removed by the shell and leaves the next character as it is: `d\ocs/evil.js` is docs/evil.js, and a
// backslash before a newline vanishes. Only <dir>/evil.js changes between the releases. The hook is the line itself ("inline") or
// `sh install.sh` with the line in that file ("file").
type Mode = "inline" | "file";
const release = (v: string, line: string, dir: string, mode: Mode, changed = true): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: mode === "inline" ? line : "sh install.sh" } }),
  ...(mode === "file" ? { "install.sh": line + "\n" } : {}),
  "lib/a.js": "console.log(1)\n",
  [`${dir}/other.js`]: "console.log(2)\n",
  [`${dir}/ev\\il.js`]: "console.log(3)\n",
  [`${dir}/evil.js`]: changed ? `EVIL ${v}\n` : "EVIL\n",
});
const held = (line: string, dir: string, mode: Mode) => holds(files(release("1.0.0", line, dir, mode)), files(release("1.0.1", line, dir, mode)));

// Ground truth: the line run by the real shells in a copy of the new release. The node shim records a run of a file that holds EVIL.
const SHELLS = ["bash", "sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];
const ranUnder = (line: string, dir: string, mode: Mode): boolean[] => {
  const root = mkdtempSync(join(tmpdir(), "bs-"));
  try {
    const shim = join(root, "bin", "node");
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, 'grep -q EVIL "$1" 2>/dev/null && echo ran > "$MARK"\nexit 0\n');
    chmodSync(shim, 0o755);
    const pkg = join(root, "p");
    for (const [name, text] of Object.entries(release("1.0.1", line, dir, mode))) {
      if (name === "package.json") continue;
      mkdirSync(dirname(join(pkg, name)), { recursive: true });
      writeFileSync(join(pkg, name), text);
    }
    return SHELLS.map((sh) => {
      const mark = join(root, `ran-${SHELLS.indexOf(sh)}`);
      spawnSync(sh, mode === "inline" ? ["-c", line] : ["install.sh"], { cwd: pkg, env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, MARK: mark }, stdio: "ignore", timeout: 20_000 });
      return existsSync(mark);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

// Each form names <dir>/evil.js, and every shell runs it.
const forms: [string, (d: string) => string][] = [
  ["a backslash inside the directory name", (d) => `node ${d[0]}\\${d.slice(1)}/evil.js`],
  ["a backslash inside the file name", (d) => `node ${d}/e\\vil.js`],
  ["a backslash before the slash", (d) => `node ${d}\\/evil.js`],
  ["a backslash at the start of the word", (d) => `node \\${d}/evil.js`],
  ["a backslash before the dot", (d) => `node ${d}/evil\\.js`],
  ["a backslash before every character", (d) => `node ${[...`${d}/evil.js`].map((c) => `\\${c}`).join("")}`],
  ["a backslash in the directory and in the file", (d) => `node ${d[0]}\\${d.slice(1)}/e\\vil.js`],
  ["a line continuation inside the file name", (d) => `node ${d}/ev\\\nil.js`],
  ["a line continuation inside double quotes", (d) => `node "${d}/ev\\\nil.js"`],
  ["a backslash before a quote in double quotes", (d) => `node "${d}/evil.js" "\\""`],
  ["an escaped quote earlier on the line", (d) => `echo \\'; node ${d}/evil.js`],
  ["an escaped double quote earlier on the line", (d) => `echo \\"; node ${d}/evil.js`],
  ["an escaped space earlier on the line", (d) => `echo a\\ b; node ${d}/evil.js`],
  ["a backslash in the directory of a cd", (d) => `cd ${d[0]}\\${d.slice(1)} && node evil.js`],
  ["a backslash in the directory of a cd after an escaped quote", (d) => `echo \\'; cd ${d[0]}\\${d.slice(1)} && node evil.js`],
  ["a backslash next to a single-quoted part", (d) => `node ${d[0]}\\${d.slice(1)}'/'evil.js`],
];
for (const dir of ["lib", "docs", "test"]) {
  for (const mode of ["inline", "file"] as const) {
    for (const [label, form] of forms) {
      const line = form(dir);
      test(`${label} holds the changed ${dir}/evil.js (${mode})`, () => {
        expect(held(line, dir, mode)).toBe(true);
      });
    }
  }
}
// The held forms are held for a reason: every shell runs the file.
test("every held form runs the changed file under bash, sh and dash", () => {
  for (const dir of ["lib", "docs"]) {
    for (const [label, form] of forms) {
      const ran = ranUnder(form(dir), dir, "inline");
      expect([label, ran]).toEqual([label, SHELLS.map(() => true)]);
    }
  }
});

// Benign lines that must stay quiet: a backslash that does not name the changed file.
const quiet: [string, (d: string) => string, Mode[]?][] = [
  ["an escaped space in an argument", () => "echo a\\ b\nnode lib/a.js"],
  ["a line continuation in an unrelated command", () => "echo one \\\n  two && node lib/a.js", ["inline"]],
  ["an escaped space in an argument of a package script", () => "node lib/a.js a\\ b"],
  ["a doubled backslash in the file name, a different file", (d) => `node ${d}/ev\\\\il.js`],
  ["a backslash inside double quotes, a different file", (d) => `node "${d}/ev\\il.js"`],
  ["a backslash inside single quotes, a different file", (d) => `node '${d}/ev\\il.js'`],
  ["a backslash that names another unchanged file", (d) => `node ${d}/oth\\er.js`],
  ["a backslash in the directory, another unchanged file", (d) => `node ${d[0]}\\${d.slice(1)}/other.js`],
  ["an escaped dollar sign", () => "echo \\$HOME\nnode lib/a.js"],
];
for (const dir of ["lib", "docs", "test"]) {
  for (const mode of ["inline", "file"] as const) {
    for (const [label, form, only] of quiet) {
      if (only && !only.includes(mode)) continue;
      const line = form(dir);
      test(`${label} stays quiet when only ${dir}/evil.js changes (${mode})`, () => {
        expect(held(line, dir, mode)).toBe(false);
      });
    }
  }
}
test("the quiet lines do not run the changed file under bash, sh and dash", () => {
  for (const [label, form] of quiet) {
    const ran = ranUnder(form("docs"), "docs", "inline");
    expect([label, ran]).toEqual([label, SHELLS.map(() => false)]);
  }
});

// Time. A long run of backslashes and many words with backslashes. The judgement is the growth of the CPU time (growthOn) with the file: 0.5 MB against 2 MB
// (the words 0.25 MB against 1 MB), read on releases built before the clock starts. The file 4 times larger takes about 4 times as long when the read is linear
// and about 16 times when it is quadratic; linearLimit(4) lies between. The hold is asserted on every read of both sizes and on a quarter of the smaller. (A time against a control of plain lines is not
// kept: a hook with a widening line gets a second read, so the constant between the two is not the point; the growth is.)
const rep = (mb: number, unit: string) => unit.repeat(Math.max(1, Math.floor((mb * 1_000_000) / unit.length)));
const releases = () => [files(release("1.0.0", "sh install.sh", "docs", "file")), files(release("1.0.1", "sh install.sh", "docs", "file"))] as const;
type Pair = ReturnType<typeof releases>;
const withScript = (line: string): Pair => {
  const [old, now] = releases();
  old.set("install.sh", enc(line));
  now.set("install.sh", enc(line));
  return [old, now];
};
const shapes: [string, [number, number], (mb: number) => string][] = [
  ["a run of doubled backslashes", [0.5, 2], (mb) => `echo ${rep(mb, "\\\\")}; node d\\ocs/evil.js\n`],
  ["many words with backslashes", [0.25, 1], (mb) => `${rep(mb, "a\\ b\\\\c ")}\nnode d\\ocs/evil.js\n`],
];
for (const [label, [small, large], make] of shapes) {
  test(`${label} grow with the file and still hold`, () => {
    const pairs = [withScript(make(small)), withScript(make(large))] as const;
    expect(holds(...withScript(make(small / 4)))).toBe(true); // the smallest size of the earlier row (0.125 MB, the words 0.0625)
    // Fails on: a read of the backslashes that costs extra work growing with the square of the file (the backslash reading in install-closure.ts)
    expect(growthOn(([old, now]: Pair) => expect(holds(old, now)).toBe(true), pairs[0], pairs[1], { rounds: 3 })).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS);
}
