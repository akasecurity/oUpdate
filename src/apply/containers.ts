// The containers lane of the host summary: report-only, read-only. Each image a compose project names (`docker compose config --images`)
// has a Created time (`docker image inspect`); one older than the limit is named STALE in the lane, so the digest shows it, unless the
// registry's tag still names that same image (`docker buildx imagetools inspect`): the tag has nothing newer to give then, and the image is
// named with its age as a note. Newer version tags are not looked up. Nothing is
// pulled, started, stopped or pruned, and the lane never changes the run's exit code.

import type { Exec } from "./exec.ts";
import type { ServiceConfig } from "./compose-local.ts";

export interface ContainersConfig {
  /** The directory of the compose project (absolute); the lane reads `docker compose config --images` there. */
  composeDir: string;
  /** An image older than this many days is STALE (default 21; 0 turns the lane off). */
  staleImageDays: number;
  /** Per-service update policy (compose-local.ts); a service not listed is "report": nothing pulled or started. */
  services?: Record<string, ServiceConfig>;
}

export const DEFAULT_STALE_IMAGE_DAYS = 21;

const DAY_MS = 86_400_000;
/** An image reference a docker argv can take: no leading "-" and no character outside a reference. */
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const PINNED_REF = /@[a-z0-9]+:[0-9a-f]{32,}$/i;
/** A ref pinned by digest never moves, so the updater will not update it: said once, with "flag" first so the fleet digest shows it. */
const pinnedText = (refs: string[]) =>
  `flag: PINNED ${refs.length === 1 ? `image ${refs[0]}` : `images ${refs.length}: ${refs.join(", ")}`} by digest, will not update`;
/**
 * What the lane says when it could not read the images. "flag" is a word the fleet digest's trouble regex matches, and it comes first: the digest's
 * short line drops a clause's parentheses and whatever follows " — ", so a reason there would leave nothing of it.
 */
const skipped = (why: string) => `flag: images not checked, ${why}`;

/** A docker call is bounded by its own short limit, not the run's 45 minutes. */
const DOCKER_TIMEOUT_MS = 30_000;

/** True only when the registry answers that the tag names a digest the host holds. Anything that cannot be read is false, so the image stays STALE. */
async function stillTagged(ref: string, x: Exec): Promise<boolean> {
  try {
    const here = await x(["docker", "image", "inspect", "--format", "{{range .RepoDigests}}{{.}} {{end}}", ref]);
    if (here.rc !== 0) return false;
    const held = here.out.split(/\s+/).filter((d) => d.includes("@")).map((d) => d.slice(d.indexOf("@") + 1));
    if (!held.length) return false;
    const there = await x(["docker", "buildx", "imagetools", "inspect", "--format", "{{.Manifest.Digest}}", ref]);
    return there.rc === 0 && held.includes(there.out.trim());
  } catch {
    return false;
  }
}

/** The lane's text, or undefined when the lane is off. */
export async function containersLane(c: ContainersConfig, exec: Exec, now: Date): Promise<string | undefined> {
  if (c.staleImageDays <= 0) return undefined;
  // soft: the run's exec returns a timeout instead of recording a failed phase, so a hung docker never changes last-run.json or the rc;
  // here it only makes the lane say docker could not run.
  const x: Exec = async (argv, o = {}) => {
    const r = await exec(argv, { ...o, soft: true, timeoutMs: DOCKER_TIMEOUT_MS });
    if (r.timedOut) throw new Error(`${argv.join(" ")} timed out`);
    return r;
  };
  try {
    if ((await x(["docker", "compose", "version"])).rc !== 0) return skipped("no compose");
    if ((await x(["docker", "info"])).rc !== 0) return skipped("no docker daemon");
    const cfg = await x(["docker", "compose", "config", "--images"], { cwd: c.composeDir });
    if (cfg.rc !== 0) return skipped("compose config failed");
    const all = [...new Set(cfg.out.split("\n").map((l) => l.trim()).filter(Boolean))];
    const pinned = all.filter((r) => PINNED_REF.test(r)).sort();
    const refs = all.filter((r) => !PINNED_REF.test(r));
    const stale: { ref: string; days: number; created: string }[] = [];
    let unknown = 0;
    const tagged: { ref: string; days: number }[] = [];
    for (const ref of refs) {
      const r = IMAGE_REF.test(ref) ? await x(["docker", "image", "inspect", "--format", "{{.Created}}", ref]) : undefined;
      // Fractional seconds past milliseconds are cut: Date.parse reads only three digits of them.
      const at = r?.rc === 0 ? Date.parse(r.out.trim().replace(/(\.\d{3})\d+/, "$1")) : NaN;
      if (Number.isNaN(at)) {
        unknown++;
        continue;
      }
      const days = Math.floor((now.getTime() - at) / DAY_MS);
      if (days <= c.staleImageDays) continue;
      if (await stillTagged(ref, x)) tagged.push({ ref, days });
      else stale.push({ ref, days, created: new Date(at).toISOString().slice(0, 10) });
    }
    const limit = `limit ${c.staleImageDays}d`;
    const unk = unknown ? `; age unknown for ${unknown} image${unknown === 1 ? "" : "s"}` : "";
    const pin = pinned.length ? `${pinnedText(pinned)}; ` : "";
    if (!refs.length) return pin.slice(0, -2) || `images within ${c.staleImageDays}d`;
    // One part per image, named beside a STALE line too: age was the only alarm for a fixed version tag, and the digest files each as a note.
    tagged.sort((a, b) => b.days - a.days || a.ref.localeCompare(b.ref));
    const older = tagged.map((t) => `; ${t.ref} is ${t.days} days old, its tag has nothing newer, a newer version tag is not checked`).join("");
    const old = tagged.length ? " or still what the tag names" : "";
    if (!stale.length) return `${pin}images within ${c.staleImageDays}d${old}${unk}${older}`;
    stale.sort((a, b) => b.days - a.days || a.ref.localeCompare(b.ref));
    const body = stale.length === 1
      ? `STALE image ${stale[0]!.ref} ${stale[0]!.days}d old (created ${stale[0]!.created}, ${limit})`
      : `STALE images ${stale.length}: ${stale.map((s) => `${s.ref} ${s.days}d`).join(", ")} (${limit})`;
    return `${pin}${body}${unk}${older}`;
  } catch {
    return skipped("docker could not run");
  }
}
