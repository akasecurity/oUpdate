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
  const pr = { number: 7, headRef: "renovate/x", headSha: "h1", baseRef: "main", baseSha: "b1", author: "renovate", headRepo: "o/r", baseRepo: "o/r" };
  const make = (body: unknown, status = 200) => giteaForge({ token: "t", login: "bot", endpoint: "https://forge.example/api/v1", fetch: (async (u: string) => (String(u).endsWith("/repos/o/r/pulls/7") ? Response.json(body, { status }) : new Response("", { status: 404 }))) as unknown as typeof fetch });
  test("is the pull request's merge_base; an answer without one, or a failed one, throws", async () => {
    expect(await make({ merge_base: "m1" }).mergeBase("o/r", pr)).toBe("m1");
    await expect(make({ merge_base: "" }).mergeBase("o/r", pr)).rejects.toThrow(/no merge base/);
    await expect(make({}, 500).mergeBase("o/r", pr)).rejects.toThrow(/500/);
  });
});

describe("giteaForge reads a base branch's current commit (OUP-803)", () => {
  const make = (answer: () => Response, seen: string[]) =>
    giteaForge({ endpoint: "https://forge.test/api", token: "t", fetch: (async (input: string | URL | Request) => (seen.push(String(input)), answer())) as typeof fetch });
  test("by the branch's name", async () => {
    const seen: string[] = [];
    expect(await make(() => Response.json({ commit: { id: "tip1" } }), seen).branchSha("o/r", "release/1.x")).toBe("tip1");
    expect(seen).toEqual(["https://forge.test/api/repos/o/r/branches/release%2F1.x"]);
  });
  test("no answer or no sha throws", async () => {
    await expect(make(() => new Response("x", { status: 404 }), []).branchSha("o/r", "main")).rejects.toThrow("404");
    await expect(make(() => Response.json({}), []).branchSha("o/r", "main")).rejects.toThrow("names no commit");
  });
  test("a PR is listed with its base branch's name", async () => {
    const pr = { number: 1, user: { login: "u" }, head: { ref: "renovate/x", sha: "h", repo: { full_name: "o/r" } }, base: { ref: "main", sha: "b", repo: { full_name: "o/r" } } };
    expect((await make(() => Response.json([pr]), []).openPulls("o/r"))[0]!.baseRef).toBe("main");
  });
});
