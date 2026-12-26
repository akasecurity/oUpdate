// scripts/os-update is run by root through a pinned grant, so it is tested as it ships: the shell test points the helper at stub
// softwareupdate and fdesetup programs and a temp allow-list, and never touches the real ones.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ROW_TIMEOUT_MS } from "./machine-speed.ts";

test("scripts/os-update passes its shell cases against stub softwareupdate and fdesetup programs", async () => {
  // Fails on: any case of scripts/os-update-test.sh (each flips one refusal, one argv or one exit code of the helper); the count line moves if a case is dropped.
  const p = Bun.spawn(["/bin/bash", join(import.meta.dir, "..", "scripts", "os-update-test.sh")], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  // The failing cases are named first: a count alone hid which ones failed on another system.
  expect(out.split("\n").filter((l) => l.startsWith("FAIL"))).toEqual([]);
  expect(out.trim().split("\n").at(-1)).toBe("pass=178 fail=0");
}, ROW_TIMEOUT_MS);

test("scripts/os-update has exactly one row, no reboot or shutdown, and no password argument of softwareupdate or fdesetup", async () => {
  // Fails on: a third row or a restart option added to the helper: the text names them.
  const text = await Bun.file(join(import.meta.dir, "..", "scripts", "os-update")).text();
  const code = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  expect([...code.matchAll(/^  ([a-z-]+)\)$/gm)].map((m) => m[1])).toEqual(["install"]);
  expect(code).not.toMatch(/reboot|shutdown|\s-R\b|softwareupdate -[a-hj-z]/);
  // The install row arms the authenticated restart (fdesetup, plist on ITS stdin, -delayminutes -1: none now) and then runs one softwareupdate call with --restart, the owner (from the root-only owner file) and the password on ITS stdin; the password is never an argument.
  expect(code.match(/"\$SU" -i "\$LABEL" --restart --user "\$OWNER" --stdinpass/g)).toHaveLength(1);
  expect(code.match(/"\$SU"/g)).toHaveLength(1);
  expect(code.match(/"\$FDE" authrestart -delayminutes -1 -inputplist/g)).toHaveLength(1);
  expect(code.match(/"\$FDE"/g)).toHaveLength(1);
  // The password variable is only ever printed into a pipe by the builtin printf: no argument, no export, no trace, no file.
  expect(code.match(/\$\{?HEX\b/g)).not.toBeNull();
  for (const l of code.split("\n").filter((l) => /\$\{?HEX\b/.test(l))) expect(l).toMatch(/printf '%s' "\$HEX" \| \/usr\/bin\/xxd -r -p|\$\{HEX:|\$\{#HEX\}/);
  // PW and ESC (the decoded line and its XML form) are only read by the builtin printf feeding a pipe, or cleared.
  for (const l of code.split("\n").filter((l) => /\$\{?(PW|ESC)\b/.test(l))) expect(l).toMatch(/^\s*(ESC=\$\{(PW|ESC)\/|printf )/);
  expect(code).not.toMatch(/\bexport\b.*(HEX|PW|ESC)|set -x|set -o xtrace|>\s*\S*\/tmp|\bmktemp\b|\becho\b.*\$HEX/);
});

test("the helper reads the owner and mode of the allow-list with the macOS stat, and the shell test swaps that one call only on another system", async () => {
  // Fails on: the owner check of scripts/os-update (a form that is not BSD stat -f) or the swap in scripts/os-update-test.sh applied on macOS: the checks would stop being the ones that run on a Mac.
  const dir = join(import.meta.dir, "..", "scripts");
  const helper = await Bun.file(join(dir, "os-update")).text();
  expect(helper).toContain("/usr/bin/stat -f '%Su %Sp'");
  expect(helper).not.toContain("stat -c");
  const t = await Bun.file(join(dir, "os-update-test.sh")).text();
  expect(t).toContain('[ "$(uname)" = Darwin ] || {');
  expect(t.match(/stat -c/g)).toHaveLength(2);
});
