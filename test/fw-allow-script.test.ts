// scripts/fw-allow is run by root through a pinned grant, so it is tested as it ships: the shell test
// points the helper at a stub firewall and a temp config and never touches the real firewall.
import { expect, test } from "bun:test";
import { join } from "node:path";

test("scripts/fw-allow passes its 23 shell cases against a stub firewall", async () => {
  // Fails on: any case of scripts/fw-allow-test.sh (each flips one refusal or call of the helper); the count line moves if a case is dropped.
  if (!(await Bun.file("/opt/homebrew/opt/tailscale/bin/tailscaled").exists())) return; // the shell test runs the real codesign on the installed tailscale binary
  const p = Bun.spawn(["/bin/bash", join(import.meta.dir, "..", "scripts", "fw-allow-test.sh")], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  expect(out.trim().split("\n").at(-1)).toBe("pass=23 fail=0");
  expect(out).not.toContain("FAIL");
});
