import { describe, expect, test } from "bun:test";
import { npmHardHit } from "../src/apply/npm.ts";
import { growthOn, HANG_GUARD_MS, lapTimer, linearLimit } from "./machine-speed.ts";

// npmHardHit scanned from every `curl` / `wget` / `base64 -d` to the next pipe, so a long value with many of them and no pipe took time quadratic in its length.
const FETCH = "pipes a network fetch straight into a shell";
const DECODE = "decodes and executes an encoded payload";

// The patterns the check used before the scan was bounded: the oracle for "accepted and held output unchanged".
const OLD_FETCH = /(curl|wget)[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh([^A-Za-z0-9_.-]|$)/im;
const OLD_DECODE = /base64\s+(-d|--decode)[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh([^A-Za-z0-9_.-]|$)/im;
const old = (s: string) => (OLD_FETCH.test(s) ? FETCH : OLD_DECODE.test(s) ? DECODE : "");

describe("npmHardHit takes time linear in the value", () => {
  // One call takes microseconds, too little to compare: each sample is as many calls as fill 20 ms on the small text, and as many on the large one.
  // Linear work gives a ratio near 8 for 8x the text, quadratic work near 64: the pin is linearLimit(8), about 22.6. (With 4x the text and a pin of 8, a linear scan
  // read up to 8.05 in a loaded full run.)
  test.each([
    ["curl", "curl "],
    ["wget", "wget "],
    ["curl lines", "curl http://x.y/z\n"],
    ["base64 -d", "base64 -d "],
    ["base64 --decode", "base64 --decode "],
  ])("%s repeated, no pipe: 8x the text takes about 8x the time, not 64x", (_n, unit) => {
    const mk = (n: number) => unit.repeat(Math.ceil(n / unit.length));
    const small = mk(32 * 1024);
    npmHardHit(small);
    let calls = 0;
    const lap = lapTimer();
    do (npmHardHit(small), calls++);
    while (lap() < 20);
    const sample = (s: string) => {
      for (let i = 0; i < calls; i++) npmHardHit(s);
    };
    expect(growthOn(sample, small, mk(256 * 1024), { confirm: linearLimit(8) })).toBeLessThan(linearLimit(8));
  }, HANG_GUARD_MS);
});

describe("npmHardHit holds and accepts what it did", () => {
  test.each([
    ["curl x | sh", FETCH],
    ["curl a\nb | sudo bash", FETCH],
    ["WGET x | ZSH;", FETCH],
    ["curl a | cat | sh", ""],
    ["curl a | shx", ""],
    ["curl a | sh-x", ""],
    ["a | sh curl", ""],
    ["curl x |sh", FETCH],
    ["curl a | cat\nb | sh", ""],
    ["base64 -d x | sh", DECODE],
    ["base64 --decode|dash", DECODE],
    ["base64 -d a | sudo   zsh\n", DECODE],
    ["base64 x | sh", ""],
    ["base64  -d", ""],
    ["x tarball registry: no", "tarball is not from the registry"],
    ["cat ~/.ssh/id", "install script touches ~/.ssh or /etc"],
    ["", ""],
  ])("%j", (input, want) => {
    expect(npmHardHit(input)).toBe(want);
    // The old patterns agree on the two pipe checks, so the expected value is theirs and not the new code's.
    if (want === FETCH || want === DECODE || (want === "" && !/tarball|ssh/.test(input))) expect(old(input)).toBe(want);
  });
  test("random strings over the pieces of both patterns agree with the old patterns", () => {
    const pieces = ["curl", "wget", "base64", "-d", "--decode", "|", " ", "\n", "sh", "bash", "zsh", "dash", "sudo", "x", "-", "."];
    let seed = 12345;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let i = 0; i < 4000; i++) {
      const s = Array.from({ length: 1 + rnd(14) }, () => pieces[rnd(pieces.length)]!).join(rnd(2) ? " " : "");
      expect([s, npmHardHit(s)]).toEqual([s, old(s)]);
    }
  });
});
