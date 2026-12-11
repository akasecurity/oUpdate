// An auto-updating cask whose bundle short version carries a dotted prefix ahead of the cask version (a browser's
// "158.1.100.62" for the cask's "1.100.62"): brew orders the whole string, reads it as newer and never lists it.
import { describe, expect, test } from "bun:test";
import { prefixedCasks, prefixedCompare } from "../../src/apply/cask-prefix.ts";

const cask = (token: string, version: string, short: string | null, o: { auto?: boolean; outdated?: boolean; long?: string } = {}) => ({
  token, version, installed: "0", bundle_short_version: short, bundle_version: o.long ?? null, auto_updates: o.auto ?? true, outdated: o.outdated ?? false,
});
const info = (...c: unknown[]) => JSON.stringify({ formulae: [], casks: c });

describe("prefixedCompare", () => {
  test("a prefix ahead of the cask version is dropped before the compare", () => {
    // Fails on: the anchor loop in prefixedCompare: the whole "158.1.100.62" compared, read as newer.
    expect(prefixedCompare("158.1.100.62", "1.101.63.0")).toBe(-1);
    expect(prefixedCompare("158.1.101.63", "1.101.63.0")).toBe(0);
    expect(prefixedCompare("158.1.102.1", "1.101.63.0")).toBe(1);
    // A bundle version with a trailing zero still reads.
    expect(prefixedCompare("158.1.101.0", "1.101.63.0")).toBe(-1);
    // Fails on: the three-part floor taken before trailing zeros are dropped: a cask "1.86.0.0" counted as two parts and was skipped.
    expect(prefixedCompare("143.1.86.0", "1.86.0.0")).toBe(0);
    expect(prefixedCompare("143.1.85.9", "1.86.0.0")).toBe(-1);
  });
  test("no prefix is read into an ordinary newer version, an older one or a non-numeric one", () => {
    // Fails on: the whole-order guard (only a bundle that sorts above the cask is looked at), the three-part floor and the anchor on the first part.
    expect(prefixedCompare("2.5.1", "2.5.0")).toBeUndefined();
    expect(prefixedCompare("2.1.2", "2.5.0")).toBeUndefined();
    // Older as a whole: brew lists it itself, so it is not read again even where the prefix pattern fits.
    expect(prefixedCompare("1.1.100.62", "1.101.63.0")).toBeUndefined();
    expect(prefixedCompare("12.2.1", "2.1")).toBeUndefined();
    expect(prefixedCompare("3.2.0", "2.9")).toBeUndefined();
    expect(prefixedCompare("3.2.10.4", "3.2.9")).toBeUndefined();
    expect(prefixedCompare("158.1.100.62", "latest")).toBeUndefined();
    // Fails on: the leading-part check in prefixedCompare: an app ahead of a lagging cask whose second part equals the cask's
    // first ("1.1.0.0" against "1.0.5.0") was read as a "1" prefix plus "1.0.0", so behind.
    expect(prefixedCompare("1.1.0.0", "1.0.5.0")).toBeUndefined();
    expect(prefixedCompare("2.2.0.0", "2.1.9.0")).toBeUndefined();
    // Fails on: the Chromium-major check in prefixedCompare: an app a major ahead of a lagging cask ("2.1.5.2" against
    // "1.5.3.0") read its major as a prefix and "1.5.2" as behind.
    expect(prefixedCompare("2.1.5.2", "1.5.3.0")).toBeUndefined();
  });
});

describe("prefixedCasks", () => {
  test("an auto-updating cask brew calls current is behind when its prefixed bundle version is older; one at the cask version is current", () => {
    // Fails on: the behind/current split in prefixedCasks.
    const r = prefixedCasks(info(cask("browser-x", "1.101.63.0,201.63", "158.1.100.62", { long: "200.62" }), cask("browser-y", "1.101.63.0", "158.1.101.63")));
    expect(r).toEqual({ behind: [{ name: "browser-x", bundle: "158.1.100.62", version: "1.101.63.0,201.63" }], current: [{ name: "browser-y", bundle: "158.1.101.63", version: "1.101.63.0" }] });
  });
  test("a cask brew already lists, one that does not update itself, or one with no bundle version is left to brew", () => {
    // Fails on: the auto_updates / outdated / bundle filter in prefixedCasks: a cask brew lists would be counted twice.
    const r = prefixedCasks(info(cask("a", "1.101.63.0", "158.1.100.62", { outdated: true }), cask("b", "1.101.63.0", "158.1.100.62", { auto: false }), cask("c", "1.101.63.0", null)));
    expect(r).toEqual({ behind: [], current: [] });
  });
  test("an answer that is not brew's info JSON is undefined", () => {
    expect(prefixedCasks("not json")).toBeUndefined();
    expect(prefixedCasks(JSON.stringify({ formulae: [] }))).toBeUndefined();
  });
});
