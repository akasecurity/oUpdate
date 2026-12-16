import { describe, expect, test } from "bun:test";
import type { GithubGroup } from "../../src/targets/pins/config.ts";
import { discoverGithub, realGithubSource, tagPattern, type DatedRelease, type GithubSource } from "../../src/targets/pins/github.ts";

const G: GithubGroup = { source: "github-release", name: "tool", repo: "example/tool", tag: "tool-v{v}", versionKey: "TOOL_VERSION", assets: { TOOL_SHA256_ARM: "tool-linux-aarch64.zip", TOOL_SHA256_X64: "tool_{v}_linux_amd64.tar.gz" }, propose: true };
const CUR = new Map([["TOOL_VERSION", "1.4.2"]]);
const H = (c: string) => c.repeat(64);
const asset = (name: string, digest?: string, url = `https://github.com/example/tool/releases/download/tool-v1.4.3/${name}`) => ({ name, browser_download_url: url, ...(digest !== undefined ? { digest } : {}) });
const rel = (tag: string, over: Partial<DatedRelease> = {}): DatedRelease => ({
  tag_name: tag,
  prerelease: false,
  draft: false,
  published_at: "2026-10-01T10:00:00Z",
  assets: [asset("tool-linux-aarch64.zip", `sha256:${H("a")}`), asset(`tool_${tag.replace("tool-v", "")}_linux_amd64.tar.gz`, `sha256:${H("b")}`)],
  ...over,
});
const src = (rels: DatedRelease[] | Error): GithubSource => ({
  releases: async () => {
    if (rels instanceof Error) throw rels;
    return rels;
  },
});

describe("github pins", () => {
  test("tagPattern captures x.y.z between the template's ends", () => {
    expect("tool-v1.4.3".match(tagPattern("tool-v{v}"))?.[1]).toBe("1.4.3");
    expect(tagPattern("tool-v{v}").test("tool-v1.4.3-rc1")).toBe(false);
    expect(tagPattern("v{v}").test("xv1.0.0")).toBe(false);
  });

  test("the newest stable matching release brings its version and published hashes", async () => {
    const d = await discoverGithub(G, CUR, src([rel("canary", { prerelease: true }), rel("tool-v1.5.0", { draft: true }), rel("tool-v1.4.3"), rel("tool-v1.4.2"), rel("tool-v2.0.0-rc1")]));
    expect(d).toMatchObject({ state: "newer", group: "tool", from: "1.4.2", to: "1.4.3", publishedAt: new Date("2026-10-01T10:00:00Z") });
    if (d.state !== "newer") throw new Error("not newer");
    expect(d.values).toEqual({ TOOL_VERSION: "1.4.3", TOOL_SHA256_ARM: H("a"), TOOL_SHA256_X64: H("b") });
    expect(d.evidence[0]).toBe("github example/tool tool-v1.4.3 (1.4.2 -> 1.4.3), published 2026-10-01T10:00:00.000Z");
  });

  // Review Focus 4: an older or equal latest never proposes; nothing matching is an error.
  test("the pinned or an older release is current", async () => {
    expect(await discoverGithub(G, CUR, src([rel("tool-v1.4.2")]))).toEqual({ state: "current", group: "tool", version: "1.4.2" });
    expect(await discoverGithub(G, CUR, src([rel("tool-v1.4.1")]))).toEqual({ state: "current", group: "tool", version: "1.4.2", note: "newest release 1.4.1 is not newer than the pin" });
    expect(await discoverGithub(G, CUR, src([rel("v9.9.9"), rel("tool-v2.0.0", { prerelease: true })]))).toEqual({ state: "error", group: "tool", why: "no stable release of example/tool has a tag like tool-v{v}" });
  });

  test("a missing digest, a second match or an off-repo url is an error", async () => {
    const noDigest = rel("tool-v1.4.3", { assets: [asset("tool-linux-aarch64.zip"), asset("tool_1.4.3_linux_amd64.tar.gz", `sha256:${H("b")}`)] });
    expect(await discoverGithub(G, CUR, src([noDigest]))).toEqual({ state: "error", group: "tool", why: "tool-linux-aarch64.zip has no published sha256 digest" });
    const twice = rel("tool-v1.4.3", { assets: [...rel("tool-v1.4.3").assets, asset("tool-linux-aarch64.zip", `sha256:${H("c")}`)] });
    expect(await discoverGithub(G, CUR, src([twice]))).toEqual({ state: "error", group: "tool", why: "tool-v1.4.3 has 2 assets named tool-linux-aarch64.zip" });
    const elsewhere = rel("tool-v1.4.3", { assets: [asset("tool-linux-aarch64.zip", `sha256:${H("a")}`, "https://downloads.example.com/tool-linux-aarch64.zip"), asset("tool_1.4.3_linux_amd64.tar.gz", `sha256:${H("b")}`)] });
    expect(await discoverGithub(G, CUR, src([elsewhere]))).toEqual({ state: "error", group: "tool", why: "tool-linux-aarch64.zip is not on example/tool's release path" });
  });

  // Review Focus 1: a hostile digest value is refused.
  test.each([`sha256:${H("a")}\nEVIL=1`, "sha256:$(id)", `sha512:${H("a")}`, `sha256:${H("A")}`])("digest %p is refused", async (dg) => {
    const bad = rel("tool-v1.4.3", { assets: [asset("tool-linux-aarch64.zip", dg), asset("tool_1.4.3_linux_amd64.tar.gz", `sha256:${H("b")}`)] });
    expect(await discoverGithub(G, CUR, src([bad]))).toEqual({ state: "error", group: "tool", why: "tool-linux-aarch64.zip has no published sha256 digest" });
  });

  test("assetKeys rewrites the versioned file name and refuses a missing or off-repo asset", async () => {
    const g: GithubGroup = { ...G, assetKeys: { TOOL_ASSET: "tool_{v}_linux_amd64.tar.gz", TOOL_ARM_NAME: "tool-linux-aarch64.zip" } };
    const d = await discoverGithub(g, CUR, src([rel("tool-v1.4.3")]));
    if (d.state !== "newer") throw new Error("not newer");
    expect(d.values.TOOL_ASSET).toBe("tool_1.4.3_linux_amd64.tar.gz");
    expect(d.values.TOOL_ARM_NAME).toBe("tool-linux-aarch64.zip");
    expect(d.values.TOOL_SHA256_X64).toBe(H("b"));
    const missing = { ...G, assetKeys: { TOOL_ASSET: "missing-{v}.tar.gz" } };
    expect(await discoverGithub(missing, CUR, src([rel("tool-v1.4.3")]))).toEqual({ state: "error", group: "tool", why: "tool-v1.4.3 has 0 assets named missing-1.4.3.tar.gz" });
    const elsewhere = { ...G, assetKeys: { TOOL_EXTRA: "tool-extra-{v}.zip" } };
    const off = rel("tool-v1.4.3", { assets: [...rel("tool-v1.4.3").assets, asset("tool-extra-1.4.3.zip", `sha256:${H("c")}`, "https://downloads.example.com/tool-extra-1.4.3.zip")] });
    expect(await discoverGithub(elsewhere, CUR, src([off]))).toEqual({ state: "error", group: "tool", why: "tool-extra-1.4.3.zip is not on example/tool's release path" });
  });

  test("propose false and the note carry through; a source failure is an error", async () => {
    const d = await discoverGithub({ ...G, propose: false, note: "coupled" }, CUR, src([rel("tool-v1.4.3")]));
    expect(d).toMatchObject({ state: "newer", propose: false, note: "coupled" });
    expect(await discoverGithub(G, CUR, src(new Error("GitHub releases HTTP 403")))).toEqual({ state: "error", group: "tool", why: "github example/tool: GitHub releases HTTP 403" });
  });

  // OUP-595: an asset that had a GitHub artifact attestation and now has none is a soft signal for the reviewer, never an error or a hold.
  describe("attestation-dropped", () => {
    const OLD_A = H("1");
    const OLD_B = H("2");
    const CURH = new Map([["TOOL_VERSION", "1.4.2"], ["TOOL_SHA256_ARM", OLD_A], ["TOOL_SHA256_X64", OLD_B]]);
    /** counts by sha256 hex; a missing entry is zero; an Error entry throws. */
    const withAtt = (counts: Record<string, number | Error>, asked: string[] = []): GithubSource => ({
      releases: async () => [rel("tool-v1.4.3")],
      attestations: async (repo, hex) => {
        asked.push(`${repo} ${hex}`);
        const c = counts[hex] ?? 0;
        if (c instanceof Error) throw c;
        return c;
      },
    });
    const run = async (g: GithubSource, cur = CURH) => {
      const d = await discoverGithub(G, cur, g);
      if (d.state !== "newer") throw new Error(`not newer: ${JSON.stringify(d)}`);
      return d;
    };
    const lines = (d: { evidence: string[] }, start: string) => d.evidence.filter((e) => e.startsWith(start));

    test("the old asset had an attestation and the new one has none: one soft-signal line naming the asset, the bump is unchanged", async () => {
      const d = await run(withAtt({ [OLD_A]: 1 }));
      expect(lines(d, "soft signal: attestation-dropped")).toEqual(["soft signal: attestation-dropped: tool-linux-aarch64.zip had a GitHub artifact attestation at 1.4.2 and has none at 1.4.3"]);
      expect(d).toMatchObject({ state: "newer", from: "1.4.2", to: "1.4.3", propose: true });
      expect(d.values).toEqual({ TOOL_VERSION: "1.4.3", TOOL_SHA256_ARM: H("a"), TOOL_SHA256_X64: H("b") });
    });

    test("each asset is judged alone: only the one that dropped is named", async () => {
      const d = await run(withAtt({ [OLD_A]: 1, [OLD_B]: 2, [H("b")]: 1 }));
      expect(lines(d, "soft signal: attestation-dropped").map((l) => l.split(":")[2]!.trim().split(" ")[0])).toEqual(["tool-linux-aarch64.zip"]);
    });

    test("no signal when the new asset is attested too, when the old one was not, or when neither was", async () => {
      expect(lines(await run(withAtt({ [OLD_A]: 1, [H("a")]: 1 })), "soft signal")).toEqual([]);
      expect(lines(await run(withAtt({ [H("a")]: 1 })), "soft signal")).toEqual([]);
      expect(lines(await run(withAtt({})), "soft signal")).toEqual([]);
    });

    test("the new asset is looked up only when the old one had an attestation, with the pinned old hash and the new published digest", async () => {
      const asked: string[] = [];
      await run(withAtt({ [OLD_A]: 1 }, asked));
      expect(asked.sort()).toEqual([`example/tool ${H("a")}`, `example/tool ${OLD_A}`, `example/tool ${OLD_B}`].sort());
    });

    test("a lookup that fails is a not-checked line, not a signal and not an error", async () => {
      const d = await run(withAtt({ [OLD_A]: new Error("GitHub attestations HTTP 502") }));
      expect(lines(d, "soft signal")).toEqual([]);
      expect(lines(d, "attestation not checked")).toEqual(["attestation not checked for tool-linux-aarch64.zip: GitHub attestations HTTP 502"]);
      const d2 = await run(withAtt({ [OLD_A]: 1, [H("a")]: new Error("GitHub attestations HTTP 500") }));
      expect(lines(d2, "soft signal")).toEqual([]);
      expect(lines(d2, "attestation not checked")).toEqual(["attestation not checked for tool-linux-aarch64.zip: GitHub attestations HTTP 500"]);
    });

    test("an error text with line breaks stays on one evidence line, cut at 200 characters", async () => {
      const d = await run(withAtt({ [OLD_A]: new Error(`bad\nEVIL=1\r\n${"x".repeat(300)}`) }));
      const [l] = lines(d, "attestation not checked");
      expect(l).toBeDefined();
      expect(l!).not.toMatch(/[\r\n]/);
      expect(l!.length).toBeLessThan(`attestation not checked for tool-linux-aarch64.zip: `.length + 201);
      expect(d.evidence.filter((e) => e.startsWith("EVIL"))).toEqual([]);
    });

    test("a source without the lookup, a pin that is not a sha256 and an empty pin ask nothing", async () => {
      expect(lines(await run(src([rel("tool-v1.4.3")]), CURH), "soft signal")).toEqual([]);
      const asked: string[] = [];
      const odd = new Map([["TOOL_VERSION", "1.4.2"], ["TOOL_SHA256_ARM", `${OLD_A}\nEVIL=1`], ["TOOL_SHA256_X64", "not-a-hash"]]);
      const d = await run(withAtt({}, asked), odd);
      expect(asked).toEqual([]);
      expect(lines(d, "attestation not checked")).toEqual([]);
      expect(lines(await run(withAtt({}, asked), CUR), "soft signal")).toEqual([]);
      expect(asked).toEqual([]);
    });

    test("the real lookup asks the attestations endpoint of the repository for the sha256 subject, with no token, and counts the list", async () => {
      const real = globalThis.fetch;
      const seen: { url: string; headers: Record<string, string> }[] = [];
      const answer = (status: number, body: unknown) => (async (url: unknown, init?: { headers?: Record<string, string> }) => {
        seen.push({ url: String(url), headers: init?.headers ?? {} });
        return new Response(JSON.stringify(body), { status });
      }) as unknown as typeof fetch;
      try {
        globalThis.fetch = answer(200, { attestations: [{ bundle: {} }, { bundle: {} }] });
        expect(await realGithubSource.attestations!("example/tool", H("a"))).toBe(2);
        expect(seen[0]!.url).toBe(`https://api.github.com/repos/example/tool/attestations/sha256:${H("a")}`);
        expect(Object.keys(seen[0]!.headers).map((k) => k.toLowerCase()).sort()).toEqual(["accept", "user-agent"]);
        globalThis.fetch = answer(200, { attestations: [] });
        expect(await realGithubSource.attestations!("example/tool", H("a"))).toBe(0);
        globalThis.fetch = answer(200, {});
        expect(await realGithubSource.attestations!("example/tool", H("a"))).toBe(0);
        globalThis.fetch = answer(403, { message: "rate limit" });
        await expect(realGithubSource.attestations!("example/tool", H("a"))).rejects.toThrow("GitHub attestations HTTP 403");
      } finally {
        globalThis.fetch = real;
      }
    });

    test("the group's assetKeys names are not hashes and are never looked up, even when the pin holds a hash", async () => {
      const asked: string[] = [];
      const g: GithubGroup = { ...G, assetKeys: { TOOL_ASSET: "tool_{v}_linux_amd64.tar.gz" } };
      await discoverGithub(g, new Map([...CURH, ["TOOL_ASSET", H("3")]]), withAtt({ [H("3")]: 1 }, asked));
      expect(asked).toEqual([`example/tool ${OLD_A}`, `example/tool ${OLD_B}`]);
    });

    describe("the lookups cost nothing when the bump cannot be proposed now, and stop at a rate limit", () => {
      const NOW = new Date("2026-10-02T10:00:00Z"); // the release is 1 day old
      const four = Array.from({ length: 4 }, (_, i): GithubGroup => ({ ...G, name: `tool${i}`, assets: { A1: "a1-{v}", A2: "a2-{v}", A3: "a3-{v}", A4: "a4-{v}" } }));
      const cur4 = new Map([["TOOL_VERSION", "1.4.2"], ...["A1", "A2", "A3", "A4"].map((k, i): [string, string] => [k, H(String(i + 1))])]);
      const rel4 = (): DatedRelease => rel("tool-v1.4.3", { assets: ["a1-1.4.3", "a2-1.4.3", "a3-1.4.3", "a4-1.4.3"].map((n, i) => asset(n, `sha256:${H("abcd"[i]!)}`)) });
      const counted = (fail?: Error): { s: GithubSource; n: () => number; rels: () => number } => {
        let calls = 0;
        let rels = 0;
        return { n: () => calls, rels: () => rels, s: { releases: async () => (rels++, [rel4()]), attestations: async () => { calls++; if (fail) throw fail; return 1; } } };
      };
      const sweep = async (c: ReturnType<typeof counted>, groups: GithubGroup[], gate?: { now: Date; cooldownDays: number }) => {
        const r = { limited: false };
        const out = [];
        for (const g of groups) out.push(await discoverGithub(g, cur4, c.s, gate, r));
        return out;
      };

      test("a group that is not proposed makes zero lookups; its release call is still made", async () => {
        const c = counted();
        const out = await sweep(c, four.map((g) => ({ ...g, propose: false })));
        expect(c.n()).toBe(0);
        expect(c.rels()).toBe(4);
        expect(out.every((d) => d.state === "newer")).toBe(true);
      });

      test("a group still inside the cooldown makes zero lookups; one past it looks up as before", async () => {
        const held = counted();
        await sweep(held, four, { now: NOW, cooldownDays: 2 });
        expect(held.n()).toBe(0);
        expect(held.rels()).toBe(4);
        const past = counted();
        await sweep(past, four, { now: NOW, cooldownDays: 1 });
        expect(past.n()).toBe(4 * 4 * 2);
      });

      test("after a 403 no further lookup is made in the run, the note is said once, and every group is still a normal bump", async () => {
        const c = counted(new Error("GitHub attestations HTTP 403"));
        const out = await sweep(c, four);
        expect(c.n()).toBe(1);
        expect(out.every((d) => d.state === "newer" && d.propose)).toBe(true);
        const notes = out.flatMap((d) => (d.state === "newer" ? d.evidence : [])).filter((e) => e.startsWith("attestation not checked"));
        expect(notes).toEqual(["attestation not checked: rate limited"]);
      });

      test("a 429 stops the run too; another failure does not", async () => {
        const c = counted(new Error("GitHub attestations HTTP 429"));
        await sweep(c, four);
        expect(c.n()).toBe(1);
        const other = counted(new Error("GitHub attestations HTTP 500"));
        await sweep(other, four);
        expect(other.n()).toBe(16);
      });
    });
  });
});
