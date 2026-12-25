import { describe, expect, test } from "bun:test";
// A namespace import, so the file still loads on a tree without verdictLine (the red run on the unfixed parse).
import * as R from "../src/review.ts";
const { reviewUpdate, parseVerdict } = R;
const verdictLine = (t: string) => R.verdictLine(t);
import type { Registry } from "../src/adapters/ecosystem/types.ts";
import type { FileMap } from "../src/prepass.ts";
import { ASK_AGAIN, FINAL } from "./apply/helpers.ts";

// OUP-504: two acceptance controls were held by answers whose text approves, because line 1 was neither APPROVE nor FLAG.
// The two shapes below are those answers, cut short; the newlines are where the model put them.
const ECHOED_LABEL = `Line 1: APPROVE This part is bundled application code from the CLI (webpack-bundled common modules): the sync service, audit service and event upload services.
- No install/lifecycle scripts, no child_process, no eval/Function/dynamic import() of remote code.
No attack indicators found.`;
const FLAGS_PROSE = `This part consists entirely of additions to a model pricing/capability metadata table (token costs, context limits, capability flags, source URLs).
It is static data with no executable code, no install hooks, no network calls and no encoded payloads. No attack indicators found.`;
// The same answer without its mention of "capability flags": any "flag" in an answer that does not open with APPROVE is final.
const NO_VERDICT = FLAGS_PROSE.replace("capability flags", "capability switches");
const OK = "APPROVE\nno attack indicators found";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const now = new Date("2026-10-21T18:00:00Z");
const registry: Registry = {
  latest: async () => undefined,
  publishedAt: async () => new Date(now.getTime() - 10 * 86_400_000),
  artifactUrls: async (_n, v) => [`https://files.example/${v}`],
};
const clean = { old: files({ "a.py": "x = 1\n" }), new: files({ "a.py": "x = 2\n" }) };

/** A reviewer that answers from a script, one entry per call, and keeps each prompt. */
function scripted(...answers: (string | Error)[]) {
  const prompts: string[] = [];
  return {
    prompts,
    reviewer: {
      name: "fake",
      review: async (p: string) => {
        prompts.push(p);
        const a = answers[prompts.length - 1];
        if (a === undefined) throw new Error(`unexpected call ${prompts.length}`);
        if (a instanceof Error) throw a;
        return a;
      },
    },
  };
}

const run = (reviewer: { name: string; review: (p: string) => Promise<string> }) =>
  reviewUpdate({ eco: "pypi", name: "pkg", from: "1.0.0", to: "1.0.1", registry, advisories: { query: async () => [] }, reviewer, cooldownDays: 7, now, loadArtifacts: async () => clean });
const reviewerLayer = (r: Awaited<ReturnType<typeof run>>) => r.layers.find((l) => l.layer === "reviewer")!;

describe("verdictLine", () => {
  test("names the two slip shapes malformed and keeps the exact words", () => {
    expect([ECHOED_LABEL, NO_VERDICT, OK, "FLAG\nexfil", "APPROVE.", " FLAG "].map(verdictLine)).toEqual(["malformed", "malformed", "APPROVE", "FLAG", "APPROVE", "FLAG"]);
  });
  test("the strict parse is unchanged: both slip shapes are still FLAG on their own", () => {
    expect([ECHOED_LABEL, NO_VERDICT].map(parseVerdict)).toEqual(["FLAG", "FLAG"]);
  });
});

describe("re-ask after a malformed line 1", () => {
  for (const [label, first] of [["an echoed \"Line 1:\" label", ECHOED_LABEL], ["an answer with no verdict line", NO_VERDICT]] as const) {
    test(`${label} is re-asked once and the second APPROVE lands, named in the detail`, async () => {
      const s = scripted(first, OK);
      const r = await run(s.reviewer);
      expect(r.decision).toBe("land");
      expect(s.prompts.length).toBe(2);
      expect(s.prompts[1]).toBe(`${s.prompts[0]}\n\n${R.REASK_NOTE}`);
      expect(r.reasked).toEqual([1]);
      expect(r.reviewerText).toEqual([OK]);
      expect(reviewerLayer(r).detail).toBe("fake APPROVE on 1 part(s); part(s) 1 re-asked: line 1 was neither APPROVE nor FLAG");
    });
  }

  test("a re-ask that answers FLAG holds with the second answer's reason", async () => {
    const s = scripted(NO_VERDICT, "FLAG\nposts the environment to a remote host");
    const r = await run(s.reviewer);
    expect(r.decision).toBe("hold");
    expect(s.prompts.length).toBe(2);
    expect(reviewerLayer(r).detail).toBe("fake FLAG on part(s) 1 of 1: posts the environment to a remote host; part(s) 1 re-asked: line 1 was neither APPROVE nor FLAG");
  });

  test("a re-ask that is malformed again is FLAG, and there is no third ask", async () => {
    const s = scripted(ECHOED_LABEL, NO_VERDICT, OK);
    const r = await run(s.reviewer);
    expect(r.decision).toBe("hold");
    expect(s.prompts.length).toBe(2);
    expect(reviewerLayer(r).verdict).toBe("stop");
    expect(r.reasked).toEqual([1]);
  });

  test("a re-asked APPROVE still goes through the contradiction check", async () => {
    const s = scripted(ECHOED_LABEL, "APPROVE\nI would flag the new postinstall hook");
    const r = await run(s.reviewer);
    expect(r.decision).toBe("hold");
    expect(s.prompts.length).toBe(2);
  });

  test("an error on the re-ask holds as a reviewer error", async () => {
    const s = scripted(NO_VERDICT, new Error("connection reset"));
    const r = await run(s.reviewer);
    expect(r.decision).toBe("hold");
    expect(reviewerLayer(r).verdict).toBe("error");
    expect(reviewerLayer(r).detail).toContain("part 1/1 failed: connection reset");
  });

  test("an exact FLAG on line 1 is never re-asked", async () => {
    const s = scripted("FLAG\nexfil", OK);
    const r = await run(s.reviewer);
    expect(r.decision).toBe("hold");
    expect(s.prompts.length).toBe(1);
    expect(r.reasked).toBeUndefined();
    expect(reviewerLayer(r).detail).toBe("fake FLAG on part(s) 1 of 1: exfil");
  });

  for (const first of [...FINAL, FLAGS_PROSE]) {
    test(`a first answer that is final (${JSON.stringify(first.slice(0, 60))}) holds with no re-ask`, async () => {
      const s = scripted(first, OK);
      const r = await run(s.reviewer);
      expect(r.decision).toBe("hold");
      expect(s.prompts.length).toBe(1);
      expect(r.reasked).toBeUndefined();
    });
  }

  for (const first of ASK_AGAIN) {
    test(`a first answer that may be asked again (${JSON.stringify(first)}) is re-asked once`, async () => {
      const s = scripted(first, OK);
      const r = await run(s.reviewer);
      expect(r.decision).toBe("land");
      expect(s.prompts.length).toBe(2);
    });
  }

  test("an exact APPROVE is never re-asked", async () => {
    const s = scripted(OK, OK);
    const r = await run(s.reviewer);
    expect(r.decision).toBe("land");
    expect(s.prompts.length).toBe(1);
  });
});
