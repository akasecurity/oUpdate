// A review that cannot end differently next time stops being asked again (OUP-810): the gate holds the package for a person. The kind of
// failure is set by the adapter that saw it, never read back from the message.
import { afterAll, describe, expect, test } from "bun:test";
import { commandReviewer } from "../src/adapters/reviewer/command.ts";
import { openaiReviewer } from "../src/adapters/reviewer/openai.ts";
import { holdStuck, stuckKind } from "../src/gate-stuck.ts";
import { reviewUpdate, type Reviewer } from "../src/review.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));
const serve = (answer: () => Response | Promise<Response>) => {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  servers.push(s);
  return `http://127.0.0.1:${s.port}/v1`;
};
const said = (content: string, finish_reason = "stop") => () => Response.json({ choices: [{ message: { content }, finish_reason }] });
const status = (n: number) => () => new Response("no", { status: n });
const late = async () => (await Bun.sleep(1000), new Response("late"));
/** Answers each request with the next of `answers`, the last one for good. */
const inTurn = (...answers: (() => Response | Promise<Response>)[]) => serve(() => (answers.length > 1 ? answers.shift()! : answers[0]!)());

const router = (bases: string[], timeoutMs = 5000) => openaiReviewer({ name: "router", baseUrls: bases, model: "m", timeoutMs, retryDelaysMs: [] });
const command = (name: string, argv: string[]) => commandReviewer({ name, argv, timeoutMs: 150 } as never);

/** One review run, the retry after a passing failure included. */
function run(reviewer: Reviewer, maxReadMs?: number) {
  const enc = new TextEncoder();
  return reviewUpdate({
    eco: "npm",
    name: "p",
    from: "1.0.0",
    to: "1.0.1",
    reviewer,
    loadArtifacts: async () => ({ old: new Map([["i.js", enc.encode("a\n")]]), new: new Map([["i.js", enc.encode("b\n")]]) }),
    registry: { publishedAt: async () => new Date(0), publisher: async () => undefined, deprecation: async () => undefined } as never,
    advisories: { query: async () => [] },
    cooldownDays: 0,
    now: new Date(),
    only: ["reviewer"],
    maxReadMs,
  });
}
const layer = async (reviewer: Reviewer) => (await run(reviewer)).layers.find((l) => l.layer === "reviewer")!;
const kind = async (reviewer: Reviewer) => stuckKind((await layer(reviewer)).failure?.kind);

describe("an error text is scrubbed before it is cut", () => {
  const paths = (pad: number) => `${"x".repeat(pad)} /opt/builder/tool/cli.js`;
  test("a command reviewer's stderr", async () => {
    for (let pad = 280; pad < 300; pad += 2) {
      const code = `process.stderr.write(${JSON.stringify(paths(pad))}); process.exit(3)`;
      const e = await commandReviewer({ name: "c", argv: [process.execPath, "-e", code] }).review("p").then(() => "answered", (x) => (x as Error).message);
      expect(e).toContain("exit 3: x");
      expect(e).not.toMatch(/\/opt|builde|\/tool/);
    }
  });

  test("the last try of a budget stop", async () => {
    for (let pad = 180; pad < 200; pad += 2) {
      const reviewer: Reviewer = { name: "r", review: async () => (await Bun.sleep(30), Promise.reject(new Error(paths(pad)))) };
      const r = await run(reviewer, 20);
      const d = r.layers.find((l) => l.layer === "reviewer")!.detail;
      expect(d).toContain("last try: ");
      expect(d).not.toMatch(/\/opt|builde|\/tool/);
    }
  });
});

describe("whitespace runs in a folder name keep no folder below them", () => {
  test("a command reviewer's stderr", async () => {
    const code = `process.stderr.write(${JSON.stringify("open /srv/a  b/alice/x.js")}); process.exit(3)`;
    const e = await commandReviewer({ name: "c", argv: [process.execPath, "-e", code] }).review("p").then(() => "answered", (x) => (x as Error).message);
    expect(e).toBe("reviewer c exit 3: open …/x.js");
  });

});

describe("a control character in the last try leaves no folder behind", () => {
  test("the last try of a budget stop", async () => {
    // Fails on: the order of stripTerminal and the collapse in the last-try line (review.ts): a dropped BEL left two spaces, which ended the path there.
    const reviewer: Reviewer = { name: "r", review: async () => (await Bun.sleep(30), Promise.reject(new Error("open /srv/a \u0007 b/alice/x.js"))) };
    const d = (await run(reviewer, 20)).layers.find((l) => l.layer === "reviewer")!.detail;
    expect(d).toContain("last try: part 1/1: open …/x.js");
  });
});

describe("the last-try line keeps no folder below any kind of space, or after a color code", () => {
  const detail = async (message: string) => {
    const reviewer: Reviewer = { name: "r", review: async () => (await Bun.sleep(30), Promise.reject(new Error(message))) };
    return (await run(reviewer, 20)).layers.find((l) => l.layer === "reviewer")!.detail;
  };
  test("non-ASCII spaces", async () => {
    // Fails on: the \s+ collapse in the last-try line (review.ts): noLocalLine collapses ASCII whitespace only, so these ended the path.
    for (const gap of ["\u00a0", "\u202f", "\u2028", "\ufeff"])
      expect(await detail(`open /srv/a${gap}b/alice/x.js`)).toContain("last try: part 1/1: open …/x.js");
  });
  test("a color code before the path", async () => {
    // Fails on: the inner noLocalLine of the last-try line (review.ts): stripTerminal drops the ESC first, and "[31m/srv" reads as part of a word.
    expect(await detail("open \u001b[31m/srv/alice/x.js")).not.toContain("alice");
  });
});

describe("what a reviewer failure is worth asking again", () => {
  for (const [what, make] of [
    ["a 422", () => status(422)],
    ["a 413", () => status(413)],
    ["a limit spent on thinking", () => () => Response.json({ error: { code: "output_limit_in_thinking" } }, { status: 422 })],
    ["a cut-off answer", () => said("APPR", "length")],
  ] as const) {
    test(`${what} never gets better`, async () => expect(await kind(router([serve(make())]))).toBe("never"));
  }

  test("an empty answer and a timeout may", async () => {
    expect(await kind(router([serve(said("  "))]))).toBe("again");
    expect(await kind(router([serve(late)], 150))).toBe("again");
    expect(await kind(command("c", ["/bin/sleep", "5"]))).toBe("again");
  });

  test("an outage is not counted, also beside a base that said 422", async () => {
    expect(await kind(router([serve(status(503))]))).toBeUndefined();
    expect(await kind(router(["http://127.0.0.1:1/v1"]))).toBeUndefined();
    expect(await kind(router([serve(status(503)), serve(status(422))]))).toBeUndefined();
  });

  test("a part asked twice is judged by its second answer", async () => {
    expect(await kind(router([inTurn(late, status(503))], 150))).toBeUndefined();
    expect(await kind(router([inTurn(status(503), status(422))]))).toBe("never");
  });

  for (const words of ["connection lost: upstream reviewer request timed out", "reviewer z failed: u: 422", "HTTP 503: answer truncated at max_tokens (1)"]) {
    test(`a command's error text decides nothing: ${words}`, async () => {
      expect(await kind(command("c", ["/bin/sh", "-c", `echo '${words}' >&2; exit 1`]))).toBeUndefined();
    });
  }

  test("a command reviewer named with a colon that runs out of time is held on the third run", async () => {
    let counts = new Map<string, number>();
    const verdicts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await run(command("a:b", ["/bin/sleep", "5"]));
      counts = holdStuck([r], counts);
      verdicts.push(r.layers.find((l) => l.layer === "reviewer")!.verdict);
    }
    expect(verdicts).toEqual(["error", "error", "stop"]);
  });
});

describe("a server that is down stays an outage when the time runs out between its retries", () => {
  for (const [what, base] of [
    ["a refused connection", () => "http://127.0.0.1:1/v1"],
    ["a 503 every time", () => serve(status(503))],
  ] as const) {
    test(what, async () => {
      const reviewer = openaiReviewer({ name: "router", baseUrls: [base()], model: "m", timeoutMs: 300 });
      expect(await kind(reviewer)).toBeUndefined();
    });
  }
});

describe("the last-try line scrubs a path after any terminal code, and a file URL a control character split (OUP-827)", () => {
  const detail = async (message: string) => {
    const reviewer: Reviewer = { name: "r", review: async () => (await Bun.sleep(30), Promise.reject(new Error(message))) };
    return (await run(reviewer, 20)).layers.find((l) => l.layer === "reviewer")!.detail;
  };
  test("the outer pass: a BEL inside file:// is dropped by stripTerminal and the URL then reads whole", async () => {
    // Fails on: the outer noLocalLine around stripTerminal in the last-try line (review.ts): remove it and the host and folders stay.
    const d = await detail("open file:\u0007//host/srv/alice/x.js");
    expect(d).toContain("last try: part 1/1: open …/x.js");
    expect(d).not.toMatch(/alice|srv|host/);
  });
  test("an erase code, a colon-form color and C1 codes before the path", async () => {
    // Fails on: the lookbehind of the local-path pattern (ident.ts), which read the final letter of the code as part of a word.
    for (const code of ["\u001b[K", "\u001b[38:5:9m", "\u009b31m", "\u009bK", "\u0090"]) {
      const d = await detail(`open ${code}/srv/alice/x.js`);
      expect(d).not.toContain("alice");
      expect(d).toContain("…/x.js");
    }
  });
});
