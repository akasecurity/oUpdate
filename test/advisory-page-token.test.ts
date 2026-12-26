// An OSV answer with more pages to come is not a complete answer: the pages are followed, and one that cannot be
// finished is an error, so it never reads as "no advisories".
import { describe, expect, test } from "bun:test";
import { osvFeed } from "../src/adapters/advisory/osv.ts";
import { hostReport } from "../src/host/report.ts";
import { reviewUpdate } from "../src/review.ts";

const feed = (results: object[]) =>
  osvFeed({ fetch: (async (url: string) => new Response(JSON.stringify(String(url).endsWith("/querybatch") ? { results } : { id: "GHSA-x" }))) as unknown as typeof fetch });
const PKG = { ecosystem: "npm", name: "left-pad", version: "1.3.0" };

// `pages` answers each querybatch call in turn; the last one repeats.
const paged = (pages: object[][], sent: { page_token?: string; version: string }[][] = []) =>
  osvFeed({
    fetch: (async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/querybatch")) return new Response(JSON.stringify({ id: decodeURIComponent(String(url).split("/").at(-1)!) }));
      sent.push(JSON.parse(String(init!.body)).queries);
      return new Response(JSON.stringify({ results: pages[Math.min(sent.length, pages.length) - 1] }));
    }) as unknown as typeof fetch,
  });
const ids = (a: { id: string; pkg: { version: string } }[]) => a.map((x) => `${x.pkg.version} ${x.id}`);

describe("an OSV result with a next page token", () => {
  test("is followed, for that query only, and every page's advisories are kept", async () => {
    const sent: { page_token?: string; version: string }[][] = [];
    const found = await paged(
      [[{ vulns: [{ id: "GHSA-a" }] }, { vulns: [{ id: "GHSA-b" }], next_page_token: "t1" }], [{ next_page_token: "t2" }], [{ vulns: [{ id: "MAL-c" }] }]],
      sent,
    ).query([PKG, { ...PKG, version: "1.2.0" }]);
    expect(ids(found)).toEqual(["1.3.0 GHSA-a", "1.2.0 GHSA-b", "1.2.0 MAL-c"]);
    expect(sent.slice(1).map((q) => q.map((x) => [x.version, x.page_token]))).toEqual([[["1.2.0", "t1"]], [["1.2.0", "t2"]]]);
  });
  test("that never ends is an error, after a bounded number of requests", async () => {
    const sent: { page_token?: string; version: string }[][] = [];
    await expect(paged([[{ next_page_token: "t" }]], sent).query([PKG])).rejects.toThrow("more pages of advisories for left-pad@1.3.0");
    expect(sent.length).toBe(20);
  });
  test("ending on the last request allowed is read", async () => {
    const pages = [...Array.from({ length: 19 }, () => [{ next_page_token: "t" }]), [{ vulns: [{ id: "GHSA-z" }] }]];
    expect(ids(await paged(pages).query([PKG]))).toEqual(["1.3.0 GHSA-z"]);
  });
  test("whose next page does not answer every query asked is an error", async () => {
    await expect(paged([[{ next_page_token: "t" }], []]).query([PKG])).rejects.toThrow("0 results for 1");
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
      advisories: paged([[{ next_page_token: "t" }, {}], [{ next_page_token: "t" }]]),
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
