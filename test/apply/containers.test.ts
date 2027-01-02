// The containers lane: report-only reads of a compose project's images (containers.ts).
import { describe, expect, test } from "bun:test";
import { containersLane } from "../../src/apply/containers.ts";
import type { Exec } from "../../src/apply/exec.ts";

const NOW = new Date("2026-12-08T12:00:00Z");
const DIR = "/srv.test/compose";
const A = "registry.example/team/app-a:1.4.0";
const B = "registry.example/team/app-b:2.0";

/** A fake docker: `created` by image ref; a ref missing from it is not pulled (inspect fails). */
function fake(o: { created?: Record<string, string>; images?: string; compose?: number; info?: number; config?: number; throws?: boolean } = {}) {
  const calls: string[] = [];
  const cwds: (string | undefined)[] = [];
  const x: Exec = async (argv, eo) => {
    const line = argv.join(" ");
    calls.push(line);
    cwds.push(eo?.cwd);
    if (o.throws) throw new Error("spawn docker ENOENT");
    if (line === "docker compose version") return { rc: o.compose ?? 0, out: "", err: "" };
    if (line === "docker info") return { rc: o.info ?? 0, out: "", err: "" };
    if (line === "docker compose config --images") return { rc: o.config ?? 0, out: o.images ?? `${A}\n${B}\n`, err: "" };
    const m = /^docker image inspect --format \{\{\.Created\}\} (\S+)$/.exec(line);
    if (m) return m[1]! in (o.created ?? {}) ? { rc: 0, out: `${o.created![m[1]!]}\n`, err: "" } : { rc: 1, out: "", err: "no such image" };
    return { rc: 127, out: "", err: "unexpected" };
  };
  return { x, calls, cwds };
}
const lane = (f: ReturnType<typeof fake>, days = 21) => containersLane({ composeDir: DIR, staleImageDays: days }, f.x, NOW);

describe("containersLane", () => {
  test("one image older than the limit: STALE with its age, created date and limit", async () => {
    // Fails on: the `days > c.staleImageDays` comparison in containersLane (containers.ts): at 37 days the image was not named.
    const f = fake({ created: { [A]: "2026-11-01T10:20:30.123456789Z", [B]: "2026-12-01T00:00:00Z" } });
    expect(await lane(f)).toBe(`STALE image ${A} 37d old (created 2026-11-01, limit 21d)`);
  });
  test("the limit itself is not stale; one day past it is (control for the comparison)", async () => {
    const at = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
    expect(await lane(fake({ images: `${A}\n`, created: { [A]: at(21) } }))).toBe("images within 21d");
    expect(await lane(fake({ images: `${A}\n`, created: { [A]: at(22) } }))).toContain("STALE image");
  });
  test("several: one line, oldest first, the count in front", async () => {
    const f = fake({ created: { [A]: "2026-11-13T00:00:00Z", [B]: "2026-10-30T00:00:00Z" } });
    expect(await lane(f)).toBe(`STALE images 2: ${B} 39d, ${A} 25d (limit 21d)`);
  });
  test("all fresh: images within the limit, and an image the host does not hold is counted unknown, never stale", async () => {
    const f = fake({ created: { [A]: "2026-12-07T00:00:00Z" } });
    expect(await lane(f)).toBe("images within 21d; age unknown for 1 image");
  });
  test("a stale image next to an unknown one says both", async () => {
    const f = fake({ created: { [A]: "2026-10-01T00:00:00Z" } });
    expect(await lane(f)).toBe(`STALE image ${A} 68d old (created 2026-10-01, limit 21d); age unknown for 1 image`);
  });
  test("staleImageDays 0 turns the lane off: no docker call at all", async () => {
    const f = fake();
    expect(await lane(f, 0)).toBeUndefined();
    expect(f.calls).toEqual([]);
  });
  test("the limit is the configured number of days", async () => {
    const f = fake({ images: `${A}\n`, created: { [A]: "2026-11-23T00:00:00Z" } });
    expect(await lane(f, 14)).toContain(`STALE image ${A} 15d old`);
    expect(await lane(f, 30)).toBe("images within 30d");
  });
  test("the compose read runs in the configured directory, and only reads: no pull, up, stop or prune", async () => {
    const f = fake({ created: { [A]: "2026-12-07T00:00:00Z", [B]: "2026-12-07T00:00:00Z" } });
    await lane(f);
    expect(f.cwds[f.calls.indexOf("docker compose config --images")]).toBe(DIR);
    expect(f.calls.filter((c) => /\b(pull|up|down|stop|rm|prune|run|restart)\b/.test(c))).toEqual([]);
  });
  test("a skipped read says flag first, and why: no compose, no daemon, a failed config, docker not runnable", async () => {
    expect(await lane(fake({ compose: 1 }))).toBe("flag: images not checked, no compose");
    expect(await lane(fake({ info: 1 }))).toBe("flag: images not checked, no docker daemon");
    expect(await lane(fake({ config: 1 }))).toBe("flag: images not checked, compose config failed");
    expect(await lane(fake({ throws: true }))).toBe("flag: images not checked, docker could not run");
  });
  test("an image reference that could be taken for an option is never passed to docker", async () => {
    const f = fake({ images: "--format=x\n-H=tcp://h\n" });
    expect(await lane(f)).toBe("images within 21d; age unknown for 2 images");
    expect(f.calls.some((c) => c.startsWith("docker image inspect"))).toBe(false);
  });
  test("a created time that is not a date is unknown", async () => {
    expect(await lane(fake({ images: `${A}\n`, created: { [A]: "not-a-date" } }))).toBe("images within 21d; age unknown for 1 image");
  });
  test("a ref pinned by digest is one flagged line, never age-checked, and the rest is reported as before", async () => {
    // Fails on: the PINNED_REF split in containersLane (containers.ts): a pinned ref went to docker image inspect and was counted unknown.
    const P = `registry.example/team/app-a@sha256:${"a".repeat(64)}`;
    const f = fake({ images: `${P}\n${B}\n`, created: { [B]: "2026-12-07T00:00:00Z" } });
    expect(await lane(f)).toBe(`flag: PINNED image ${P} by digest, will not update; images within 21d`);
    expect(f.calls.some((c) => c.includes("@sha256"))).toBe(false);
    expect(await lane(fake({ images: `${P}\n` }))).toBe(`flag: PINNED image ${P} by digest, will not update`);
  });
  test("several pinned refs, and a stale image beside a pinned one: both said, pinned first", async () => {
    const P = `registry.example/team/app-a@sha256:${"a".repeat(64)}`;
    const Q = `registry.example/team/app-c@sha256:${"b".repeat(64)}`;
    expect(await lane(fake({ images: `${Q}\n${P}\n` }))).toBe(`flag: PINNED images 2: ${P}, ${Q} by digest, will not update`);
    const f = fake({ images: `${P}\n${A}\n`, created: { [A]: "2026-10-01T00:00:00Z" } });
    expect(await lane(f)).toBe(`flag: PINNED image ${P} by digest, will not update; STALE image ${A} 68d old (created 2026-10-01, limit 21d)`);
  });
  test("a tag that only looks like a digest is not pinned", async () => {
    const f = fake({ images: "registry.example/team/app-a:sha256-abc\n", created: { "registry.example/team/app-a:sha256-abc": "2026-12-07T00:00:00Z" } });
    expect(await lane(f)).toBe("images within 21d");
  });
  test("a docker call that times out is 'docker could not run', and every call is soft with its own short limit", async () => {
    // Fails on: the soft, bounded exec in containersLane (containers.ts): the calls ran with the run's limit and a timeout was read as "no compose".
    const seen: { soft?: boolean; timeoutMs?: number }[] = [];
    const x: Exec = async (_argv, o) => {
      seen.push({ soft: o?.soft, timeoutMs: o?.timeoutMs });
      return { rc: 124, out: "", err: "", timedOut: true };
    };
    expect(await containersLane({ composeDir: DIR, staleImageDays: 21 }, x, NOW)).toBe("flag: images not checked, docker could not run");
    const ok = fake({ created: { [A]: "2026-12-07T00:00:00Z", [B]: "2026-12-07T00:00:00Z" } });
    const y: Exec = async (argv, o) => {
      seen.push({ soft: o?.soft, timeoutMs: o?.timeoutMs });
      return ok.x(argv, o);
    };
    seen.length = 0;
    await containersLane({ composeDir: DIR, staleImageDays: 21 }, y, NOW);
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.every((c) => c.soft === true && c.timeoutMs === 30_000)).toBe(true);
  });
});

// An old image that is still what its tag names is not red (INF-469).
describe("containersLane, old image against the registry", () => {
  const OLD = "2026-11-01T00:00:00Z"; // 37 days before NOW
  const HERE = `sha256:${"a".repeat(64)}`;
  const NEWER = `sha256:${"b".repeat(64)}`;
  /** `local`: the image's repo digests; `remote`: what the registry's tag names, or how the read fails. */
  function registry(o: { local?: string; remote?: string; rc?: number; slow?: boolean }) {
    const base = fake({ images: `${A}\n`, created: { [A]: OLD } });
    const x: Exec = async (argv, eo) => {
      const line = argv.join(" ");
      if (line === `docker image inspect --format {{range .RepoDigests}}{{.}} {{end}} ${A}`) {
        return { rc: 0, out: o.local === undefined ? "\n" : `registry.example/team/app-a@${o.local} \n`, err: "" };
      }
      if (line === `docker buildx imagetools inspect --format {{.Manifest.Digest}} ${A}`) {
        if (o.slow) return { rc: 124, out: "", err: "", timedOut: true };
        return { rc: o.rc ?? 0, out: `${o.remote ?? ""}\n`, err: "" };
      }
      return base.x(argv, eo);
    };
    return containersLane({ composeDir: DIR, staleImageDays: 21 }, x, NOW);
  }
  const OLDER = `${A} is 37 days old, its tag has nothing newer, a newer version tag is not checked`;
  const STALE = `STALE image ${A} 37d old (created 2026-11-01, limit 21d)`;

  test("the tag still names the image on the host: not STALE, and the lane says why", async () => {
    // Fails on: the `held.includes(there.out.trim())` comparison in containers.ts.
    expect(await registry({ local: HERE, remote: HERE })).toBe(`images within 21d or still what the tag names; ${OLDER}`);
  });
  test("an old tagged image is still named when another image is STALE", async () => {
    // Fails on: the `${older}` in the STALE return of containersLane (containers.ts): the older image was dropped from the line.
    const base = fake({ created: { [A]: OLD, [B]: "2026-10-30T00:00:00Z" } });
    const x: Exec = async (argv, eo) => {
      const line = argv.join(" ");
      if (line === `docker image inspect --format {{range .RepoDigests}}{{.}} {{end}} ${A}`) return { rc: 0, out: `registry.example/team/app-a@${HERE}\n`, err: "" };
      if (line === `docker buildx imagetools inspect --format {{.Manifest.Digest}} ${A}`) return { rc: 0, out: `${HERE}\n`, err: "" };
      return base.x(argv, eo);
    };
    expect(await containersLane({ composeDir: DIR, staleImageDays: 21 }, x, NOW)).toBe(`STALE image ${B} 39d old (created 2026-10-30, limit 21d); ${OLDER}`);
  });
  test("the tag names another digest: STALE", async () => {
    expect(await registry({ local: HERE, remote: NEWER })).toBe(STALE);
  });
  test("what cannot be read is STALE: failed read, timeout, no digest in the answer, no repo digest on the host", async () => {
    expect(await registry({ local: HERE, remote: HERE, rc: 1 })).toBe(STALE);
    expect(await registry({ local: HERE, slow: true })).toBe(STALE);
    expect(await registry({ local: HERE, remote: "not a digest" })).toBe(STALE);
    expect(await registry({ remote: HERE })).toBe(STALE);
  });
});
