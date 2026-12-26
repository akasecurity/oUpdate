// An artifact over a size cap is the same on every run: it is a hold for a person, not an error to try again.
import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArtifact } from "../src/artifact.ts";
import { comment, gateState } from "../src/gate.ts";
import { classifyOutcome, reviewUpdate, type ReviewInput } from "../src/review.ts";

const dir = mkdtempSync(join(tmpdir(), "overcap-"));
mkdirSync(join(dir, "package"));
writeFileSync(join(dir, "package/a.js"), "x".repeat(3000));
writeFileSync(join(dir, "package/b.js"), "y".repeat(1000));
const TGZ = join(dir, "example-sdk-1.0.0.tgz");
Bun.spawnSync(["bsdtar", "-czf", TGZ, "-C", dir, "package/a.js", "package/b.js"]);

const review = (loadArtifacts: ReviewInput["loadArtifacts"]) =>
  reviewUpdate({
    eco: "npm",
    name: "example-sdk",
    from: "1.0.0",
    to: "1.0.1",
    reviewer: { name: "fake", review: async () => "APPROVE\nfine" },
    loadArtifacts,
    registry: { publishedAt: async () => new Date(0), publisher: async () => undefined, deprecation: async () => undefined } as never,
    advisories: { query: async () => [] },
    cooldownDays: 0,
    now: new Date(),
  });
const layer = (r: Awaited<ReturnType<typeof review>>, name: string) => r.layers.find((l) => l.layer === name)!;
const over = (opts: { maxBytes?: number; maxEntries?: number }) => async () => ({ old: await readArtifact(TGZ, opts), new: new Map() });

describe("an artifact over a size cap", () => {
  for (const [what, opts, says] of [
    ["declared bytes", { maxBytes: 1500 }, "artifact declares 4000 bytes, over the 1500 cap by 2500: example-sdk-1.0.0.tgz"],
    ["entries", { maxEntries: 1 }, "artifact has 2 entries, over the 1 cap by 1: example-sdk-1.0.0.tgz"],
  ] as const) {
    test(`${what}: a hold for a person that says what was over and by how much, with no local path`, async () => {
      const r = await review(over(opts));
      expect(layer(r, "reviewer")).toMatchObject({ verdict: "stop", detail: `too large for model review: ${says}` });
      expect(r.layers.filter((l) => l.verdict === "error")).toEqual([]);
      expect(r.decision).toBe("hold");
      expect(classifyOutcome(r)).toBe("held-human");
      expect(gateState([r])).toBe("failure");
      const text = comment("abc", "`bun.lock`", "failure", [r], []);
      expect(text).toContain(says);
      expect(text).not.toContain(dir);
    });
  }
  test("a file name with a space and a newline still shows no local path", async () => {
    const odd = join(dir, "my sdk\n1.0.0.tgz");
    copyFileSync(TGZ, odd);
    const r = await review(async () => ({ old: await readArtifact(odd, { maxBytes: 1500 }), new: new Map() }));
    expect(layer(r, "reviewer").detail).toEndWith("cap by 2500: my sdk 1.0.0.tgz");
    expect(comment("abc", "`bun.lock`", "failure", [r], [])).not.toContain(dir);
  });
  test("any other load failure is still an error, tried again", async () => {
    const r = await review(async () => {
      throw new Error("registry HTTP 503");
    });
    expect(layer(r, "reviewer").verdict).toBe("error");
    expect(gateState([r])).toBe("pending");
    rmSync(dir, { recursive: true, force: true });
  });
});
