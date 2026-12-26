import { afterAll, describe, expect, test } from "bun:test";
import { openaiReviewer } from "../src/adapters/reviewer/openai.ts";

const ok = () => Response.json({ choices: [{ message: { content: "APPROVE\nno attack indicators found" } }] });
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

function flaky(failures: number, status = 503) {
  const hits = { n: 0 };
  const s = Bun.serve({ port: 0, fetch: () => (++hits.n <= failures ? new Response("loading", { status }) : ok()) });
  servers.push(s);
  return { hits, base: `http://127.0.0.1:${s.port}` };
}

describe("openaiReviewer retries a cold-loading route", () => {
  test("503 twice then 200 succeeds on the third try", async () => {
    const { hits, base } = flaky(2);
    const r = openaiReviewer({ name: "local", baseUrls: [base], model: "m", retryDelaysMs: [1, 1, 1] });
    expect(await r.review("hi")).toBe("APPROVE\nno attack indicators found");
    expect(hits.n).toBe(3);
  });

  test("a 503 that never clears fails after the backoff is used up", async () => {
    const { hits, base } = flaky(99);
    const r = openaiReviewer({ name: "local", baseUrls: [base], model: "m", retryDelaysMs: [1, 1] });
    await expect(r.review("hi")).rejects.toThrow(/503/);
    expect(hits.n).toBe(3);
  });

  test("other errors are not retried", async () => {
    const { hits, base } = flaky(99, 500);
    const r = openaiReviewer({ name: "local", baseUrls: [base], model: "m", retryDelaysMs: [1, 1] });
    await expect(r.review("hi")).rejects.toThrow(/500/);
    expect(hits.n).toBe(1);
  });

  test("connection refused is retried until the server comes up", async () => {
    const probe = Bun.serve({ port: 0, fetch: ok });
    const port = probe.port;
    probe.stop(true);
    const r = openaiReviewer({ name: "local", baseUrls: [`http://127.0.0.1:${port}`], model: "m", retryDelaysMs: [50, 50, 50, 200] });
    const pending = r.review("hi");
    await new Promise((res) => setTimeout(res, 80));
    servers.push(Bun.serve({ port, fetch: ok }));
    expect(await pending).toBe("APPROVE\nno attack indicators found");
  });
});

describe("the retries share one deadline per base", () => {
  test("a stalling 503 route gives up at timeoutMs, not per attempt, and the next base is tried", async () => {
    const { base: bad } = flaky(99);
    const good = Bun.serve({ port: 0, fetch: ok });
    servers.push(good);
    const r = openaiReviewer({ name: "local", baseUrls: [bad, `http://127.0.0.1:${good.port}`], model: "m", retryDelaysMs: [200, 200, 200, 200, 200, 200], timeoutMs: 300 });
    const t0 = Date.now();
    expect(await r.review("hi")).toBe("APPROVE\nno attack indicators found");
    expect(Date.now() - t0).toBeLessThan(900);
  });
});

describe("a 422 that says the output limit was reached while thinking", () => {
  const server = (status: number, body: string) => {
    const hits = { n: 0 };
    const s = Bun.serve({ port: 0, fetch: () => (++hits.n, new Response(body, { status, headers: { "content-type": "application/json" } })) });
    servers.push(s);
    return { hits, base: `http://127.0.0.1:${s.port}` };
  };
  const cutOff = JSON.stringify({ error: { code: "output_limit_in_thinking", message: "the output limit was reached while the model was thinking" } });

  test("ends the call like a cut-off answer: no next base, no retry, not transient", async () => {
    // Fails on: the status 422 test before `fail(base, String(r.status), ...)` in review (openai.ts), which sent the same prompt to the next base
    const first = server(422, cutOff);
    const second = server(200, "");
    const next = Bun.serve({ port: 0, fetch: () => (++second.hits.n, ok()) });
    servers.push(next);
    const r = openaiReviewer({ name: "local", baseUrls: [first.base, `http://127.0.0.1:${next.port}`], model: "m", retryDelaysMs: [1, 1] });
    const e = await r.review("hi").then(() => undefined, (x: unknown) => x as Error & { transient?: boolean });
    expect(e).toBeInstanceOf(Error);
    expect(e?.message).toMatch(/output limit.*thinking/);
    expect(e?.transient).toBe(false);
    expect(first.hits.n).toBe(1);
    expect(second.hits.n).toBe(0);
  });

  test("any other 422 still goes on to the next base", async () => {
    const first = server(422, JSON.stringify({ error: { code: "invalid_request", message: "bad field" } }));
    const next = Bun.serve({ port: 0, fetch: ok });
    servers.push(next);
    const r = openaiReviewer({ name: "local", baseUrls: [first.base, `http://127.0.0.1:${next.port}`], model: "m", retryDelaysMs: [1] });
    expect(await r.review("hi")).toBe("APPROVE\nno attack indicators found");
    expect(first.hits.n).toBe(1);
  });

  // A 422 body sent as a stream that starts with `head`, then stalls (never ends) or breaks off; or sends `head` and an endless run of filler.
  const streamed = (head: string, then: "stall" | "reset" | "endless") => {
    const seen = { n: 0, sent: 0 };
    const s = Bun.serve({
      port: 0,
      idleTimeout: 30,
      fetch: () => {
        ++seen.n;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(head));
            seen.sent += head.length;
            if (then === "reset") setTimeout(() => c.error(new Error("reset")), 100); // after the head has reached the client
          },
          async pull(c) {
            if (then !== "endless") return await new Promise<void>(() => {});
            const chunk = new Uint8Array(64 * 1024).fill(120);
            c.enqueue(chunk);
            seen.sent += chunk.length;
            await new Promise((r) => setTimeout(r, 1));
          },
        });
        return new Response(body, { status: 422, headers: { "content-type": "application/json" } });
      },
    });
    servers.push(s);
    return { seen, base: `http://127.0.0.1:${s.port}` };
  };
  const second = () => {
    const hits = { n: 0 };
    const s = Bun.serve({ port: 0, fetch: () => (++hits.n, ok()) });
    servers.push(s);
    return { hits, base: `http://127.0.0.1:${s.port}` };
  };

  test("another error code that only repeats the words in its message goes on to the next base", async () => {
    // Fails on: outputLimitInThinking in openai.ts, which matched the words anywhere in the body (a diff in the prompt that holds them, echoed by a server, ended the call)
    const first = server(422, JSON.stringify({ error: { code: "invalid_request", message: "input contains output_limit_in_thinking" } }));
    const next = second();
    const r = openaiReviewer({ name: "local", baseUrls: [first.base, next.base], model: "m", retryDelaysMs: [1] });
    expect(await r.review("hi")).toBe("APPROVE\nno attack indicators found");
    expect(next.hits.n).toBe(1);
  });

  test("a 422 body that stalls does not use up the caller's time: the next base is tried", async () => {
    // Fails on: readErrorBody in openai.ts, which waited for the whole body under the call's own signal (the caller's cap, then nothing left for the next base)
    const first = streamed("{\"error\":{\"code\":\"invalid_re", "stall");
    const next = second();
    const r = openaiReviewer({ name: "local", baseUrls: [first.base, next.base], model: "m", retryDelaysMs: [1] });
    const t0 = Date.now();
    expect(await r.review("hi", { timeoutMs: 6000 })).toBe("APPROVE\nno attack indicators found");
    expect(next.hits.n).toBe(1);
    expect(Date.now() - t0).toBeLessThan(4500);
  }, 15000);

  test("a 422 body of any size is read only up to a limit", async () => {
    // Fails on: ERROR_BODY_MAX_BYTES in readErrorBody (openai.ts), which read the whole body into memory
    const first = streamed("{\"error\":{\"code\":\"invalid_request\",\"message\":\"", "endless");
    const next = second();
    const r = openaiReviewer({ name: "local", baseUrls: [first.base, next.base], model: "m", retryDelaysMs: [1] });
    expect(await r.review("hi", { timeoutMs: 6000 })).toBe("APPROVE\nno attack indicators found");
    expect(next.hits.n).toBe(1);
    expect(first.seen.sent).toBeLessThan(16 * 1024 * 1024);
  }, 15000);

  test.each(["stall", "reset"] as const)("a body that names the code and then %s still ends the call", async (then) => {
    // Fails on: readErrorBody (openai.ts) dropping what it had read when the read failed, so the next base's answer replaced the cut-off one
    const first = streamed("{\"error\":{\"code\":\"output_limit_in_thinking\",\"mess", then);
    const next = second();
    const r = openaiReviewer({ name: "local", baseUrls: [first.base, next.base], model: "m", retryDelaysMs: [1] });
    const e = await r.review("hi", { timeoutMs: 6000 }).then(() => undefined, (x: unknown) => x as Error & { transient?: boolean });
    expect(e?.message).toMatch(/output limit.*thinking/);
    expect(e?.transient).toBe(false);
    expect(next.hits.n).toBe(0);
  }, 15000);
});
