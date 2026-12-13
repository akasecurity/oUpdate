import { describe, expect, test } from "bun:test";
import { isKnownNpmPart, npmParts } from "../src/host/npm-line.ts";

describe("npmParts", () => {
  test("parts are split on the writers' semicolon", () => {
    expect(npmParts("FAILED — tool; upgraded: other; claude-code: 2.4.0")).toEqual(["FAILED — tool", "upgraded: other", "claude-code: 2.4.0"]);
  });
  test("the split is on the writers' semicolon and space: a bare semicolon inside a part stays in it", () => {
    expect(npmParts("upgraded: a;b; FAILED — c")).toEqual(["upgraded: a;b", "FAILED — c"]);
  });
  test("a batch hold keeps the rest of its reason whole, up to the claude-code part", () => {
    expect(npmParts("FLAGGED — FLAG: warning; ERROR — x; FAILED — y; claude-code: 2.4.0")).toEqual(["FLAGGED — FLAG: warning; ERROR — x; FAILED — y", "claude-code: 2.4.0"]);
    expect(npmParts("STRUCTURAL FLAG — a; FAILED — b")).toEqual(["STRUCTURAL FLAG — a; FAILED — b"]);
  });
  test("a flag: part ends a batch hold's reason: it is its own part, with or without claude-code after it", () => {
    // Fails on: the join in npmParts (npm-line.ts): a bun lane flag swallowed into the FLAGGED hold, so it never shows as its own Waiting line.
    const flag = "flag: bun.lock could not be read, integrity of current packages not checked";
    expect(npmParts(`FLAGGED — plain installed 1.0.0 (bun.lock integrity a, the registry's b); ${flag}`)).toEqual(["FLAGGED — plain installed 1.0.0 (bun.lock integrity a, the registry's b)", flag]);
    expect(npmParts(`FLAGGED — x; FAILED — y; ${flag}; claude-code: 2.4.0`)).toEqual(["FLAGGED — x; FAILED — y", flag, "claude-code: 2.4.0"]);
  });
  test("an off-version flag is no reason: the parts after it stay parts", () => {
    expect(npmParts("FLAGGED — a installed 1, reviewed 2; ERROR — pending query failed")).toEqual(["FLAGGED — a installed 1, reviewed 2", "ERROR — pending query failed"]);
  });
  test("a hold that merely starts like the off-version form is a hold", () => {
    expect(npmParts("FLAGGED — a installed 1, reviewed 2 and more; FAILED — z")).toEqual(["FLAGGED — a installed 1, reviewed 2 and more; FAILED — z"]);
  });
});

describe("isKnownNpmPart", () => {
  test("the bun lane's flag part is known, with no semicolon inside it", () => {
    // Fails on: the `flag: ` entry of KNOWN_PART (npm-line.ts): the shadow report kept the part as unrecognized.
    expect(isKnownNpmPart("flag: bun.lock could not be read, integrity of current packages not checked")).toBe(true);
    expect(isKnownNpmPart("flag: a; b")).toBe(false);
  });
});
