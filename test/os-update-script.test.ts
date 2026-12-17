// scripts/os-update is run by root through a pinned grant, so it is tested as it ships: the shell test points the helper at stub
// softwareupdate and fdesetup programs and a temp allow-list, and never touches the real ones.
import { expect, test } from "bun:test";
import { join } from "node:path";

test("scripts/os-update passes its shell cases against stub softwareupdate and fdesetup programs", async () => {
  // Fails on: any case of scripts/os-update-test.sh (each flips one refusal, one argv or one exit code of the helper); the count line moves if a case is dropped.
  const p = Bun.spawn(["/bin/bash", join(import.meta.dir, "..", "scripts", "os-update-test.sh")], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  // The failing cases are named first: a count alone hid which ones failed on another system.
  expect(out.split("\n").filter((l) => l.startsWith("FAIL"))).toEqual([]);
  expect(out.trim().split("\n").at(-1)).toBe("pass=162 fail=0");
});

test("scripts/os-update has exactly two rows, no restart option and no password argument of softwareupdate", async () => {
  // Fails on: a third row or a restart option added to the helper: the text names them.
  const text = await Bun.file(join(import.meta.dir, "..", "scripts", "os-update")).text();
  const code = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  expect([...code.matchAll(/^  ([a-z-]+)\)$/gm)].map((m) => m[1])).toEqual(["install", "authrestart"]);
  expect(code).not.toMatch(/reboot|shutdown|--restart|\s-R\b|softwareupdate -[a-hj-z]/);
  // The install row is one softwareupdate call with the owner (from the root-only owner file) and the password on ITS stdin; the password is never an argument.
  expect(code.match(/"\$SU" -i "\$LABEL" --user "\$OWNER" --stdinpass/g)).toHaveLength(1);
  expect(code.match(/"\$SU"/g)).toHaveLength(1);
  expect(code.match(/exec "\$FDE" authrestart/g)).toHaveLength(1);
  // The password variable is only ever printed into a pipe by the builtin printf: no argument, no export, no trace, no file.
  expect(code.match(/\$\{?HEX\b/g)).not.toBeNull();
  for (const l of code.split("\n").filter((l) => /\$\{?HEX\b/.test(l))) expect(l).toMatch(/printf '%s' "\$HEX" \| \/usr\/bin\/xxd -r -p|\$\{HEX:|\$\{#HEX\}/);
  expect(code).not.toMatch(/\bexport\b.*(HEX|PW)|set -x|set -o xtrace|>\s*\S*\/tmp|\bmktemp\b|\becho\b.*\$HEX/);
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
