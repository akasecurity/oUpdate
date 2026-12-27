// The docker-compose leg over the fake broker: reads only by named verbs, the script's diff and pre-gate, two
// reviewers, and a write only with apply on a real run, carrying the run id, the verdict and the hold list.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ComposeLeg, Target } from "../../src/targets/model.ts";
import type { OpenBroker } from "../../src/targets/broker/broker.ts";
import { composeLeg } from "../../src/targets/compose/compose.ts";
import { MISSING_ID } from "../../src/targets/compose/evidence.ts";
import type { LegContext } from "../../src/targets/run.ts";
import { TROUBLE_WORDS } from "../../src/targets/summary.ts";
import { A, ans, brokerAnswer, evidenceRows, fakeReviewer, openBroker, RUN, X, type FakeTarget } from "./fake-broker.ts";

const APP = "registry.example/team/app-a:1";
const DB = "registry.example/team/app-b:16";
const NOW = new Date(2026, 9, 25, 3, 0);
const OK = "1. none\n2. Verdict: APPROVE";
const TARGET: Target = { id: "host-a", os: "linux", reach: { kind: "test-broker", plugin: true }, legs: [], schedule: { every: "night" }, summaryTo: "/status/host-a.tsv" };
const leg = (o: Partial<ComposeLeg> = {}): ComposeLeg => ({ kind: "docker-compose", apply: false, prune: true, ...o });
const ctx = (target: OpenBroker, dryRun = false): LegContext => ({ target: TARGET, reach: target, dryRun, now: NOW });

const state = (app = { local: A("a"), running: A("a") }, extra: string[][] = []) =>
  ans([["CONFIG", X("c")], ["SVC", "app", APP, app.local, app.running], ["SVC", "db", DB, A("b"), A("b")], ...extra]);
const CAND_APP = ans(evidenceRows({ digest: A("d"), config: A("c"), history: ["RUN echo v2", "RUN base layer"] }));
const CAND_DB = ans(evidenceRows({ digest: A("e"), config: A("b"), history: ["RUN db"] }));
const RUN_APP = ans(evidenceRows({ id: A("a"), history: ["RUN echo v1", "RUN base layer"] }));

function scene(o: { state?: string; candApp?: string; runApp?: string; extra?: FakeTarget } = {}): FakeTarget {
  return {
    ...o.extra,
    answers: {
      "compose.state": o.state ?? state(),
      "image.candidate": (p) => (p.ref === APP ? (o.candApp ?? CAND_APP) : p.ref === DB ? CAND_DB : ans([], 3)),
      "image.evidence": (p) => (p.id === A("a") ? (o.runApp ?? RUN_APP) : ans([], 3)),
      ...o.extra?.answers,
    },
  };
}
function reviewers(first = OK, second = OK) {
  const r = fakeReviewer("first-model", first);
  const o = fakeReviewer("second-model", second);
  return { r, o, reviewers: { first: r.reviewer, second: o.reviewer } };
}
const verbs = (requests: { params: Record<string, unknown> }[]) => requests.map((q) => q.params.verb);
const writes = <T extends { action: string }>(requests: T[]) => requests.filter((q) => q.action === "store.oup.write");

describe("docker-compose leg", () => {
  test("nothing changed is up to date: no running evidence read, no review", async () => {
    const { target, requests } = openBroker(scene({ candApp: ans(evidenceRows({ digest: A("d"), config: A("a"), history: ["RUN echo v1", "RUN base layer"] })) }));
    const { r, reviewers: rv } = reviewers();
    const res = await composeLeg(leg(), ctx(target), target, rv);
    expect(res).toMatchObject({ summary: "up to date", trouble: false, parity: { changed: [], pregate: [] } });
    expect(verbs(requests)).toEqual(["compose.state", "image.candidate", "image.candidate"]);
    expect(r.prompts).toHaveLength(0);
  });

  test("a running id equal to the candidate's manifest digest is also unchanged (either image store)", async () => {
    const { target } = openBroker(scene({ candApp: ans(evidenceRows({ digest: A("a"), config: A("c"), history: ["RUN x"] })) }));
    expect((await composeLeg(leg(), ctx(target), target, reviewers().reviewers)).summary).toBe("up to date");
  });

  test("a changed image is reviewed with the ported prompt; review only, it would update and writes nothing", async () => {
    const { target, requests } = openBroker(scene());
    const { r, o, reviewers: rv } = reviewers();
    const res = await composeLeg(leg(), ctx(target), target, rv);
    expect(res).toMatchObject({ summary: `would update 1 (${APP})`, trouble: false, parity: { changed: [APP], pregate: [], verdict: { first: "APPROVE", second: "APPROVE" } } });
    expect(r.prompts[0]).toContain("Today is 2026-10-25.");
    expect(r.prompts[0]).toContain(`Updated images:\n<<<BEGIN UNTRUSTED DATA: updated images>>>\n| ${APP}\n<<<END UNTRUSTED DATA: updated images>>>\n\nLayer changes (docker history diff, new layers only):\n<<<BEGIN UNTRUSTED DATA: layer changes>>>\n| [${APP}]\n| RUN echo v2\n<<<END UNTRUSTED DATA: layer changes>>>\n\nKNOWN-NORMAL BASELINE`);
    expect(o.prompts).toEqual(r.prompts);
    expect(writes(requests)).toHaveLength(0);
    expect(res.lines).toContain(`  ${APP}: running image -> candidate`);
    expect(res.lines).toContain("    RUN echo v2");
  });

  test("the planted ENTRYPOINT is blocked by the pre-gate even when both models approve (Review Focus 1)", async () => {
    const f = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/planted-image.json"), "utf8"));
    const { target, requests } = openBroker(scene({ candApp: ans(evidenceRows({ ...f.candidate, digest: A("d"), config: A("c") })), runApp: ans(evidenceRows({ ...f.running, id: A("a") })) }));
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, reviewers().reviewers);
    expect(res.summary).toBe("blocked (1 changed — pre-gate: 1 hit)");
    expect(res.trouble).toBe(true);
    expect(res.parity?.pregate).toEqual(['ENTRYPOINT/CMD changed: ["/init"]|null -> ["/bin/sh","-c","/app/hooks/prestart.sh && /init"]|null']);
    expect(writes(requests)).toHaveLength(0);
  });

  test("a first FLAG holds everything; the second model is not asked", async () => {
    const { target } = openBroker(scene());
    const { o, reviewers: rv } = reviewers("1. RUN echo v2\n2. Verdict: FLAG new layer");
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, rv);
    expect(res).toMatchObject({ summary: "blocked (1 changed — review: first FLAG)", trouble: true, parity: { verdict: { first: "FLAG", second: "not asked" } } });
    expect(o.prompts).toHaveLength(0);
  });

  test("a candidate that cannot be read is BASELINE MISSING and holds (Review Focus 1)", async () => {
    const { target } = openBroker(scene({ candApp: ans([], 3) }));
    const res = await composeLeg(leg(), ctx(target), target, reviewers().reviewers);
    expect(res.summary).toBe("blocked (1 changed — pre-gate: 1 hit)");
    expect(res.parity?.pregate).toEqual([MISSING_ID]);
    expect(res.lines).toContain(`${APP} candidate: image.candidate: target read failed: box-oup: read failed (rc 3: a tool failed)`);
  });

  test("a held (redacted) candidate is BASELINE MISSING and holds", async () => {
    const { target } = openBroker(scene({ extra: { replies: { "image.candidate": (p) => (p.ref === APP ? { status: "approved", result: { run_id: RUN, held: "EVIDENCE REDACTED" } } : undefined) } } }));
    const res = await composeLeg(leg(), ctx(target), target, reviewers().reviewers);
    expect(res.summary).toBe("blocked (1 changed — pre-gate: 1 hit)");
    expect(res.lines).toContain(`${APP} candidate: image.candidate: held by the broker: EVIDENCE REDACTED`);
  });

  test("a BUILD service is reported and never read", async () => {
    // The BUILD tag is a template literal: oss-scan reads a quoted "build" as a host name.
    const { target, requests } = openBroker(scene({ state: state(undefined, [["SVC", "tool", "tool:dev", A("f"), A("f")], [`BUILD`, "tool"]]) }));
    const res = await composeLeg(leg(), ctx(target), target, reviewers().reviewers);
    expect(res.lines).toContain("tool: built locally; reported, never reviewed");
    expect(requests.filter((q) => q.params.verb === "image.candidate").map((q) => q.params.ref)).toEqual([APP, DB]);
  });

  test("a compose.state refusal is not checked", async () => {
    const { target } = openBroker(scene({ extra: { replies: { "compose.state": { status: "denied", reason: "caller not listed" } } } }));
    expect(await composeLeg(leg(), ctx(target), target, reviewers().reviewers)).toMatchObject({ summary: "not checked — compose.state: broker denied: caller not listed", trouble: true });
  });

  test("apply: compose.apply carries only the run id, the verdict and the hold list; then prune, only the run id", async () => {
    const { target, requests } = openBroker(scene());
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, reviewers().reviewers);
    expect(res).toMatchObject({ summary: `updated (${APP})`, trouble: false });
    expect(res.lines.filter((l) => l.includes("[broker request req-"))).toEqual(["compose.apply: rc 0 (ok) [broker request req-5]", "image.prune: rc 0 (ok) [broker request req-6]"]);
    const sha = createHash("sha256").update(brokerAnswer(CAND_APP) + brokerAnswer(CAND_DB) + brokerAnswer(RUN_APP)).digest("hex");
    const verdict = { items: { app: "APPROVE", db: "HOLD" }, reviewers: { first: "first-model", second: "second-model" }, evidence_sha256: sha };
    expect(writes(requests).map((q) => (q as { params: unknown }).params)).toEqual([
      { verb: "compose.apply", run_id: RUN, verdict, hold: ["db"] },
      { verb: "image.prune", run_id: RUN },
    ]);
  });

  test("apply on a dry run writes nothing", async () => {
    const { target, requests } = openBroker(scene());
    expect((await composeLeg(leg({ apply: true }), ctx(target, true), target, reviewers().reviewers)).summary).toBe(`would update 1 (${APP})`);
    expect(writes(requests)).toHaveLength(0);
  });

  const REQUEST_LINE = "compose.apply request (dry run, not sent): ";
  const printedRequest = (lines: string[]) => lines.filter((l) => l.startsWith(REQUEST_LINE)).map((l) => JSON.parse(l.slice(REQUEST_LINE.length)));

  test("apply on a dry run prints the compose.apply request the real run sends, and sends nothing (OUP-750)", async () => {
    // Fails on: the dry-run branch of composeLeg (compose.ts): it printed only would update N (refs), not the request.
    const dry = openBroker(scene());
    const dryRes = await composeLeg(leg({ apply: true }), ctx(dry.target, true), dry.target, reviewers().reviewers);
    const real = openBroker(scene());
    await composeLeg(leg({ apply: true }), ctx(real.target), real.target, reviewers().reviewers);
    const sent = writes(real.requests).map((q) => (q as { params: unknown }).params)[0];
    expect(sent).toMatchObject({ verb: "compose.apply" });
    expect(printedRequest(dryRes.lines)).toEqual([sent]);
    expect(writes(dry.requests)).toHaveLength(0);
    expect(dry.requests.map((q) => q.params.verb)).toEqual(real.requests.map((q) => q.params.verb).slice(0, dry.requests.length));
    // The words around it name each service's decision, both reviewers, the evidence sha and each ref's running and candidate digests.
    const text = dryRes.lines.join("\n");
    expect(text).toContain("  app: APPROVE");
    expect(text).toContain("  db: HOLD");
    expect(text).toContain("  reviewers: first-model, second-model");
    expect(text).toContain(`  evidence sha256: ${(sent as { verdict: { evidence_sha256: string } }).verdict.evidence_sha256}`);
    expect(text).toContain(`  ${APP}: running ${A("a")} -> candidate ${A("d")}`);
    expect(dryRes.summary).toBe(`would update 1 (${APP})`);
  });

  test("a dry run without apply prints no request, and a dry run whose every changed service is held says nothing would be sent", async () => {
    // Fails on: the leg.apply guard of the request lines (compose.ts): a review-only target showed a request it never sends.
    const off = openBroker(scene());
    expect(printedRequest((await composeLeg(leg(), ctx(off.target, true), off.target, reviewers().reviewers)).lines)).toEqual([]);
    const drift = openBroker(scene({ state: state({ local: A("a"), running: A("b") }), extra: { answers: { "image.evidence": (p) => (p.id === A("b") ? RUN_APP : ans([], 3)) } } }));
    const res = await composeLeg(leg({ apply: true }), ctx(drift.target, true), drift.target, reviewers().reviewers);
    expect(printedRequest(res.lines)).toEqual([]);
    expect(res.lines).toContain("compose.apply would not be asked: every changed service is held");
  });

  test.each([
    [6, "FAILED — compose.apply: rc 6 (failed after a change, rolled back); the broker suspends the standing entry until it is approved again"],
    [null, "FAILED — compose.apply: no rc came back; the broker suspends the standing entry until it is approved again"],
    [9, "blocked (compose.apply: rc 9 (an apply ran under 20 h ago))"],
  ] as [number | null, string][])("compose.apply rc %p: %s; no prune (Review Focus 3)", async (rc, summary) => {
    const { target, requests } = openBroker(scene({ extra: { writeRc: { "compose.apply": rc } } }));
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, reviewers().reviewers);
    expect(res).toMatchObject({ summary, trouble: true });
    expect(TROUBLE_WORDS.test(res.summary)).toBe(true);
    expect(verbs(requests)).not.toContain("image.prune");
  });

  test("a failed prune after an ok apply is trouble", async () => {
    const { target } = openBroker(scene({ extra: { writeRc: { "image.prune": 3 } } }));
    expect((await composeLeg(leg({ apply: true }), ctx(target), target, reviewers().reviewers)).summary).toBe(`updated (${APP}) · prune FAILED — image.prune: rc 3 (a tool failed); the broker suspends the standing entry until it is approved again`);
  });

  const RUN_APP2 = ans(evidenceRows({ id: A("e"), history: ["RUN echo v2"] }));
  const shared = (app2: string[]) => ans([["CONFIG", X("c")], ["SVC", "app", APP, A("a"), A("a")], app2, ["SVC", "db", DB, A("b"), A("b")]]);
  const evid = { "image.evidence": (p: Record<string, unknown>) => (p.id === A("a") ? RUN_APP : RUN_APP2) };

  test("services sharing a ref: every distinct running image is diffed against the candidate (Codex 1)", async () => {
    const { target, requests } = openBroker(scene({ state: shared(["SVC", "app2", APP, A("e"), A("e")]), extra: { answers: evid } }));
    const rv = reviewers();
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, rv.reviewers);
    expect(requests.filter((q) => q.params.verb === "image.evidence").map((q) => q.params.id)).toEqual([A("a"), A("e")]);
    expect(rv.r.prompts[0]).toContain(`[${APP} (running ${"a".repeat(12)})]`);
    expect(rv.r.prompts[0]).toContain(`[${APP} (running ${"e".repeat(12)})]`);
    expect(rv.r.prompts[0]).toMatch(/running e{12}\)\]\n\| RUN base layer/);
    expect((writes(requests)[0]!.params.verdict as { items: unknown }).items).toEqual({ app: "APPROVE", app2: "APPROVE", db: "HOLD" });
    expect(res.summary).toBe(`updated (${APP})`);
  });

  test("services sharing a ref: one with no running container has no baseline and is held (Codex 1)", async () => {
    const { target, requests } = openBroker(scene({ state: shared(["SVC", "app2", APP, A("e"), "-"]), extra: { answers: evid } }));
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, reviewers().reviewers);
    expect(requests.filter((q) => q.params.verb === "image.evidence").map((q) => q.params.id)).toEqual([A("a")]);
    const w = writes(requests)[0]!.params as { verdict: { items: unknown }; hold: unknown };
    expect(w.verdict.items).toEqual({ app: "APPROVE", app2: "HOLD", db: "HOLD" });
    expect(w.hold).toEqual(["app2", "db"]);
    expect(res.summary).toBe(`updated (${APP}) · held (no running container: app2)`);
    expect(res.trouble).toBe(true);
  });

  test("services sharing a ref: a drifted one's running image is diffed too, and it stays held", async () => {
    const st = ans([["CONFIG", X("c")], ["SVC", "app", APP, A("f"), A("a")], ["SVC", "app2", APP, A("e"), A("e")], ["SVC", "db", DB, A("b"), A("b")]]);
    const { target, requests } = openBroker(scene({ state: st, extra: { answers: evid } }));
    await composeLeg(leg(), ctx(target), target, reviewers().reviewers);
    expect(requests.filter((q) => q.params.verb === "image.evidence").map((q) => q.params.id)).toEqual([A("a"), A("e")]);
  });

  test("drift: a local image that differs from the running one is reviewed but held", async () => {
    const { target, requests } = openBroker(scene({ state: state({ local: A("f"), running: A("a") }) }));
    const res = await composeLeg(leg({ apply: true }), ctx(target), target, reviewers().reviewers);
    expect(res).toMatchObject({ summary: "blocked (1 changed, every one held) · held (local image differs from running: app)", trouble: true, parity: { changed: [APP] } });
    expect(writes(requests)).toHaveLength(0);
  });

  test("evidence reads go one at a time, so the broker's return order is the request order", async () => {
    const t = openBroker(scene());
    let live = 0;
    let most = 0;
    const exec: typeof t.target.exec = async (argv, o) => {
      live++;
      most = Math.max(most, live);
      await new Promise((r) => setTimeout(r, 1));
      try {
        return await t.target.exec(argv, o);
      } finally {
        live--;
      }
    };
    await composeLeg(leg(), ctx(t.target), { ...t.target, exec }, reviewers().reviewers);
    expect(t.requests.filter((q) => q.params.verb === "image.candidate" || q.params.verb === "image.evidence").length).toBeGreaterThan(2);
    expect(most).toBe(1);
  });
});
