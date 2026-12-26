// An OSV answer with more pages to come is not a complete answer, so it never reads as "no advisories".
import { describe, expect, test } from "bun:test";
import { osvFeed } from "../src/adapters/advisory/osv.ts";
import { hostReport } from "../src/host/report.ts";
import { reviewUpdate } from "../src/review.ts";

const feed = (results: object[]) =>
  osvFeed({ fetch: (async (url: string) => new Response(JSON.stringify(String(url).endsWith("/querybatch") ? { results } : { id: "GHSA-x" }))) as unknown as typeof fetch });
const PKG = { ecosystem: "npm", name: "left-pad", version: "1.3.0" };

describe("an OSV result with a next page token", () => {
  test("alone, is an error", async () => {
    await expect(feed([{ next_page_token: "t" }]).query([PKG])).rejects.toThrow("more pages");
  });
  test("beside a first page of advisories, is an error", async () => {
    await expect(feed([{ vulns: [{ id: "GHSA-x" }], next_page_token: "t" }]).query([PKG])).rejects.toThrow("more pages");
  });
  test("on one package of a batch, is an error for the batch", async () => {
    await expect(feed([{}, { next_page_token: "t" }]).query([PKG, { ...PKG, version: "1.2.0" }])).rejects.toThrow("left-pad@1.2.0");
  });
  test("without a token, an empty result is still no advisories", async () => {
    expect(await feed([{}]).query([PKG])).toEqual([]);
  });

  test("holds a review", async () => {
    const r = await reviewUpdate({
      eco: "npm",
      name: "left-pad",
      from: "1.2.0",
      to: "1.3.0",
      advisories: feed([{ next_page_token: "t" }, {}]),
      cooldownDays: 0,
      now: new Date(),
      registry: { publishedAt: async () => new Date(0), publisher: async () => undefined, deprecation: async () => undefined } as never,
      reviewer: { name: "none", review: async () => "APPROVE" },
      loadArtifacts: async () => ({ old: new Map(), new: new Map() }),
      only: ["advisory"],
    });
    expect(r.layers.find((l) => l.layer === "advisory")).toMatchObject({ verdict: "error", detail: expect.stringContaining("more pages") });
    expect(r.decision).toBe("hold");
  });

  test("leaves a host report with no advisory list and a note that the lookup failed", async () => {
    const npmLs = JSON.stringify({ dependencies: { "left-pad": { version: "1.3.0" } } });
    const report = await hostReport({
      host: "h",
      raw: { swVers: "", brewInfo: "", npmLs, docker: "", clis: "", brewOutdated: "", npmOutdated: "", softwareUpdate: "" },
      prevLog: "",
      prev: undefined,
      now: new Date(),
      feed: feed([{ next_page_token: "t" }]),
    });
    expect(report.advisories).toBeNull();
    expect(report.notes.join("\n")).toContain("advisory lookup failed: osv querybatch: more pages");
  });
});
