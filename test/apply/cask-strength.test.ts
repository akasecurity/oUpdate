import { describe, expect, test } from "bun:test";
import { applyCaskRule, readApproved, strengthOf, weakenedBy, type CaskStrength } from "../../src/apply/cask-strength.ts";

const HEX = "b".repeat(64);
const S = (sha256: CaskStrength["sha256"], url: CaskStrength["url"]): CaskStrength => ({ sha256, url });

describe("strengthOf", () => {
  test.each([
    [{ sha256: HEX, url: "https://e.test/a" }, S("hex", "https")],
    [{ sha256: HEX.toUpperCase(), url: "HTTPS://e.test/a" }, S("hex", "https")],
    [{ sha256: "no_check", url: "http://e.test/a" }, S("no_check", "http")],
    [{ sha256: HEX, url: "ftp://e.test/a" }, S("hex", "http")],
  ])("%j reads as %j", (def, want) => {
    // Fails on: strengthOf (cask-strength.ts): a form of sha256 or url read as the wrong strength.
    expect(strengthOf(def)).toEqual(want);
  });
  test.each([undefined, {}, { sha256: HEX }, { url: "https://e.test/a" }, { sha256: "abc", url: "https://e.test/a" }, { sha256: HEX, url: "e.test/a" }, { sha256: 1, url: 2 }])("%j is unknown", (def) => {
    // Fails on: strengthOf (cask-strength.ts): a definition that cannot be read was given a strength.
    expect(strengthOf(def as never)).toBeUndefined();
  });
});

describe("weakenedBy", () => {
  test("only a change for the worse is named, each field on its own", () => {
    // Fails on: weakenedBy (cask-strength.ts): a strengthening, an unchanged weak field or one field's change hiding the other.
    expect(weakenedBy(S("hex", "https"), S("no_check", "http"))).toEqual(["sha256 hex -> no_check", "url https -> http"]);
    expect(weakenedBy(S("hex", "https"), S("no_check", "https"))).toEqual(["sha256 hex -> no_check"]);
    expect(weakenedBy(S("hex", "https"), S("hex", "http"))).toEqual(["url https -> http"]);
    expect(weakenedBy(S("no_check", "http"), S("no_check", "http"))).toEqual([]);
    expect(weakenedBy(S("no_check", "http"), S("hex", "https"))).toEqual([]);
  });
});

describe("readApproved", () => {
  const fs = (read: () => Promise<string | undefined>) => ({ readState: read });
  test("a missing file is empty; a read failure, bad JSON, a list and a bad entry are not", async () => {
    // Fails on: readApproved (cask-strength.ts): an unreadable record read as empty, so the next write wiped it.
    expect(await readApproved(fs(async () => undefined), "/s")).toEqual({});
    expect(await readApproved(fs(async () => JSON.stringify({ a: S("hex", "https") })), "/s")).toEqual({ a: S("hex", "https") });
    expect(await readApproved(fs(async () => { throw new Error("EACCES"); }), "/s")).toBeUndefined();
    for (const t of ["{no", "[]", "null", "3", JSON.stringify({ a: { sha256: "hex" } }), JSON.stringify({ a: { sha256: "x", url: "https" } })]) expect(await readApproved(fs(async () => t), "/s"), t).toBeUndefined();
    expect(await readApproved({} as never, "/s")).toBeUndefined();
  });
});

describe("applyCaskRule", () => {
  const defs = (o: Record<string, { sha256?: unknown; url?: unknown }>) => new Map(Object.entries(o));
  test("an unreadable record holds every cask and proposes no write", () => {
    // Fails on: the fail-closed branch of applyCaskRule (cask-strength.ts): a cask landed with no record to compare against.
    const r = applyCaskRule(["a", "b"], defs({}), undefined);
    expect(r.kept).toEqual([]);
    expect(r.held.map((h) => h.name)).toEqual(["a", "b"]);
    expect(r.next).toBeUndefined();
  });
  test("an unchanged cask proposes no write; a name that is an object key of the prototype is just a name", () => {
    // Fails on: the changed check of applyCaskRule (cask-strength.ts): a write every run, or a prototype key read as a record.
    const same = applyCaskRule(["a"], defs({ a: { sha256: HEX, url: "https://e.test/a" } }), { a: S("hex", "https") });
    expect(same.kept).toEqual(["a"]);
    expect(same.next).toBeUndefined();
    const proto = applyCaskRule(["constructor"], defs({ constructor: { sha256: "no_check", url: "http://e.test/a" } }), {});
    expect(proto.kept).toEqual(["constructor"]);
    expect(Object.getOwnPropertyDescriptor(proto.next, "constructor")?.value).toEqual(S("no_check", "http"));
    expect(proto.log.join("\n")).toContain("cask constructor: first seen");
  });
  test("seeds are recorded only for casks with no record that are not pending, never held, and say would record in a dry run", () => {
    // Fails on: the seed loop of applyCaskRule (cask-strength.ts): a seed over an existing record, over a pending cask, of an unreadable definition, or a dry run that claims it recorded.
    const seeds = defs({ old: { sha256: "no_check", url: "http://e.test/o" }, pend: { sha256: HEX, url: "https://e.test/p" }, fresh: { sha256: HEX, url: "https://e.test/f" }, odd: { sha256: "?", url: "x" } });
    const r = applyCaskRule(["pend"], defs({ pend: { sha256: HEX, url: "https://e.test/p" } }), { old: S("hex", "https") }, { seeds });
    expect(r.next).toEqual({ old: S("hex", "https"), fresh: S("hex", "https"), pend: S("hex", "https") });
    expect(r.held).toEqual([]);
    expect(r.log.join("\n")).toContain("1 installed cask recorded");
    const dry = applyCaskRule([], new Map(), {}, { seeds, dryRun: true });
    expect(dry.log.join("\n")).toContain("would record");
    expect(dry.log.join("\n")).not.toContain(" recorded");
  });
});
