// A key or configured headers go over plain http to a .localhost name only when every address the resolver gives is loopback
// (loopbackName in config-rules.ts, keySafeUrlResolved in openai.ts). The resolver is the stubbed edge.
import { expect, test } from "bun:test";
import { loopbackName } from "../src/adapters/reviewer/config-rules.ts";
import { keySafeUrlResolved } from "../src/adapters/reviewer/openai.ts";

const answers = (...addresses: string[]) => {
  const asked: string[] = [];
  const lookup = async (h: string) => {
    asked.push(h);
    return addresses.map((address) => ({ address }));
  };
  return { asked, lookup };
};
const failing = async (): Promise<{ address: string }[]> => {
  throw new Error("ENOTFOUND");
};

test("a .localhost name that resolves to loopback only is a safe http base", async () => {
  const r = answers("::1", "127.0.0.1");
  expect(await keySafeUrlResolved("http://models.localhost:8080/v1/chat/completions", r.lookup)).toBe(true);
  expect(r.asked).toEqual(["models.localhost"]);
});

test("a nested .localhost name and a trailing dot are read the same way", async () => {
  expect(await loopbackName("a.b.localhost", answers("127.0.0.2").lookup)).toBe(true);
  expect(await loopbackName("models.localhost.", answers("::ffff:127.0.0.1").lookup)).toBe(true);
});

test("a .localhost name with any address off the machine is not safe", async () => {
  expect(await keySafeUrlResolved("http://models.localhost:8080/", answers("127.0.0.1", "203.0.113.5").lookup)).toBe(false);
  expect(await keySafeUrlResolved("http://models.localhost:8080/", answers("198.51.100.9").lookup)).toBe(false);
});

test("a .localhost name the resolver fails on or gives nothing for is not safe", async () => {
  expect(await keySafeUrlResolved("http://models.localhost:8080/", failing)).toBe(false);
  expect(await keySafeUrlResolved("http://models.localhost:8080/", answers().lookup)).toBe(false);
});

test("a name that only contains localhost is never looked up", async () => {
  for (const host of ["localhost.example.com", "models.localhost.example.com", "notlocalhost", "x-localhost"]) {
    const r = answers("127.0.0.1");
    expect(await loopbackName(host, r.lookup)).toBe(false);
    expect(r.asked).toEqual([]);
  }
});

test("https and the literal loopback names need no lookup", async () => {
  const r = answers("203.0.113.5");
  expect(await keySafeUrlResolved("https://models.example.com/", r.lookup)).toBe(true);
  expect(await keySafeUrlResolved("http://127.0.0.1:8080/", r.lookup)).toBe(true);
  expect(await keySafeUrlResolved("http://localhost:8080/", r.lookup)).toBe(true);
  expect(r.asked).toEqual([]);
});

// End to end through the system resolver, where it holds to RFC 6761 (macOS, systemd-resolved, nss-myhostname): the health probe
// with configured headers reaches a stub served on loopback by a .localhost name. Skipped where the resolver gives anything else.
const NAME = "oupdate-test.localhost";
const resolves = await loopbackName(NAME);
test.if(resolves)("configured headers go over plain http to a .localhost name that resolves to loopback", async () => {
  // Fails on: the keySafeUrl skip in probeHealth (openai.ts) before keySafeUrlResolved: the base was "base skipped" and never asked.
  let seen = null as string | null;
  const s = Bun.serve({ port: 0, hostname: "::", fetch: (req) => ((seen = req.headers.get("x-api-key")), Response.json({ choices: [{ message: { content: "ok" } }] })) });
  try {
    const { probeHealth } = await import("../src/adapters/reviewer/openai.ts");
    const r = await probeHealth({ name: "example-router", baseUrls: [`http://${NAME}:${s.port}`], model: "example-model", retryDelaysMs: [1], headers: { "x-api-key": "example" } });
    expect(r).toBeUndefined();
    expect(seen).toBe("example");
  } finally {
    s.stop(true);
  }
});
