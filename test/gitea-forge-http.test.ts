import { describe, expect, test } from "bun:test";
import { giteaForge } from "../src/adapters/forge/gitea.ts";

describe("giteaForge plain http", () => {
  test("the token is never sent to a plain http endpoint on a non-loopback host; loopback is allowed", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => (urls.push(String(u)), Response.json([]))) as unknown as typeof fetch;
    const bad = giteaForge({ token: "t", login: "bot", endpoint: "http://forge.example/api/v1", fetch: f });
    await expect(bad.openPulls("o/r")).rejects.toThrow(/token is not sent over plain http/);
    expect(urls).toEqual([]);
    const ok = giteaForge({ token: "t", login: "bot", endpoint: "http://localhost:3000/api/v1", fetch: f });
    await ok.openPulls("o/r").catch(() => {});
    expect(urls.length).toBeGreaterThan(0);
  });
});

describe("giteaForge mergeBase (OUP-787)", () => {
  const pr = { number: 7, headRef: "renovate/x", headSha: "h1", baseSha: "b1", author: "renovate", headRepo: "o/r", baseRepo: "o/r" };
  const make = (body: unknown, status = 200) => giteaForge({ token: "t", login: "bot", endpoint: "https://forge.example/api/v1", fetch: (async (u: string) => (String(u).endsWith("/repos/o/r/pulls/7") ? Response.json(body, { status }) : new Response("", { status: 404 }))) as unknown as typeof fetch });
  test("is the pull request's merge_base; an answer without one, or a failed one, throws", async () => {
    expect(await make({ merge_base: "m1" }).mergeBase("o/r", pr)).toBe("m1");
    await expect(make({ merge_base: "" }).mergeBase("o/r", pr)).rejects.toThrow(/no merge base/);
    await expect(make({}, 500).mergeBase("o/r", pr)).rejects.toThrow(/500/);
  });
});
