// Tools installed from a vendor's .pkg (not by brew, npm or bun) are invisible to the package managers. apply.pkgInstallers lists them: each has a display name, the macOS
// package receipt id and the project's GitHub repository. This lane only REPORTS: it reads the installed version from the receipt (`pkgutil --pkg-info`, no root needed)
// and the newest stable release from GitHub (appbundle.ts: realAppNet.releases, latestStable, newer), and a newer release goes into the freshness record as kind "installer",
// so the days behind, the loud line, last-run.json and the digest come from the existing code. It downloads and installs nothing; a person installs it.
// An entry it cannot check (no receipt, a version that is no plain X.Y.Z, a GitHub failure) is one log line naming the entry and the reason: it counts as not checked
// (its earlier day in the record is kept through `kept`), never as current, and never a failure of the run.

import { latestStable, newer, type AppNet } from "./appbundle.ts";
import type { FreshSeen } from "./freshness.ts";
import { oneLine } from "./freshness.ts";
import type { RunCtx } from "./run-ctx.ts";

export interface PkgInstaller {
  /** The display name: what the record and the lines call it. */
  name: string;
  /** The macOS package receipt id (`pkgutil --pkgs` lists them). */
  receipt: string;
  /** The project's GitHub repository, "owner/name". */
  repo: string;
}

const PKGUTIL = "/usr/sbin/pkgutil";
/** The bound of the one local command (a read of the receipt database). */
const PKGUTIL_MS = 30_000;
const PLAIN = /^\d+\.\d+\.\d+$/;

/** The outcome for one entry: a newer release, nothing to say, or a reason it could not be checked. */
export type InstallerResult = { status: "behind"; installed: string; latest: string } | { status: "current" | "ahead"; installed: string; latest: string } | { status: "unchecked"; why: string };

/** The receipt's version from `pkgutil --pkg-info` text: the line `version: X.Y.Z`, for the receipt asked about only. */
function receiptVersion(id: string, out: string): { version: string } | { why: string } {
  const lines = out.split("\n").map((l) => l.replace(/\r$/, ""));
  const ids = lines.filter((l) => l.startsWith("package-id: "));
  if (ids.length !== 1 || ids[0] !== `package-id: ${id}`) return { why: `pkgutil answered for another receipt than ${id}` };
  const vs = lines.filter((l) => l.startsWith("version: "));
  if (vs.length !== 1) return { why: `the receipt ${id} has no single version line` };
  const v = vs[0]!.slice("version: ".length).trim();
  return PLAIN.test(v) ? { version: v } : { why: `the receipt's version "${oneLine(v).slice(0, 40)}" is not a plain X.Y.Z` };
}

/** One entry: the installed version from the receipt, the newest stable release from GitHub. Never throws. */
export async function checkInstaller(rt: Pick<RunCtx, "x">, net: Pick<AppNet, "releases">, e: PkgInstaller): Promise<InstallerResult> {
  const unchecked = (why: string): InstallerResult => ({ status: "unchecked", why });
  let installed: string;
  try {
    const r = await rt.x([PKGUTIL, "--pkg-info", e.receipt], { soft: true, timeoutMs: PKGUTIL_MS });
    if (r.spawnFailed) return unchecked(`pkgutil could not run (${oneLine(r.err)})`);
    if (r.timedOut) return unchecked("pkgutil timed out");
    if (r.rc !== 0) return unchecked(/No receipt/i.test(r.err) ? `no receipt ${e.receipt} on this Mac` : `pkgutil exited ${r.rc} for the receipt ${e.receipt}`);
    const v = receiptVersion(e.receipt, r.out);
    if ("why" in v) return unchecked(v.why);
    installed = v.version;
  } catch (err) {
    return unchecked(`pkgutil could not run (${oneLine(err)})`);
  }
  let latest: string;
  try {
    const rels = await net.releases(e.repo);
    if (!Array.isArray(rels)) return unchecked(`GitHub answered for ${e.repo} with something that is not a release list`);
    const best = latestStable(rels);
    if (!best) return unchecked(`no stable release (a tag vX.Y.Z) found for ${e.repo}`);
    latest = best.tag_name.replace(/^v/, "");
  } catch (err) {
    return unchecked(`GitHub failed for ${e.repo} (${oneLine(err)})`);
  }
  if (newer(latest, installed)) return { status: "behind", installed, latest };
  return { status: newer(installed, latest) ? "ahead" : "current", installed, latest };
}

/**
 * The lane, in a real run and a dry run: every entry is checked and the freshness collector told once. The kind counts as queried for the whole list, so an entry that failed is
 * named in `kept` (its earlier day stays) and the others neither prune it nor make it look current. Nothing is downloaded or installed, and nothing here fails the run.
 */
export async function installersStep(rt: RunCtx): Promise<string[] | undefined> {
  const { cfg, log, fresh, opts } = rt;
  if (!cfg.pkgInstallers.length || opts.isStopping?.()) return undefined;
  log.push("", "--- vendor installers (report only) ---");
  const net = opts.appNet ?? (await import("./appbundle.ts")).realAppNet;
  const seen: FreshSeen[] = [];
  const failed = new Set<string>();
  /** One text per entry that could not be checked: a summary row each (the record has no earlier entry to show for one never checked). */
  const rows: string[] = [];
  for (const e of cfg.pkgInstallers) {
    // checkInstaller does not throw; the catch is for whatever its callers (a seam, the fs) might: one entry's surprise is its own line, never the run's abort.
    const res = await checkInstaller(rt, net, e).catch((err): InstallerResult => ({ status: "unchecked", why: `unexpected error (${oneLine(err)})` }));
    if (res.status === "unchecked") {
      failed.add(e.name);
      log.push(`  ${e.name}: not checked — ${res.why}`);
      rows.push(`${e.name}: not checked — ${oneLine(res.why)}`);
    } else if (res.status === "behind") {
      seen.push({ kind: "installer", name: e.name, from: res.installed, to: res.latest });
      log.push(`  ${e.name}: installed ${res.installed}, newer release ${res.latest} on GitHub (${e.repo}); a person installs it, oUpdate does not`);
    } else if (res.status === "ahead") {
      log.push(`  ${e.name}: installed ${res.installed} is newer than the newest stable release ${res.latest}; nothing to report`);
    }
  }
  fresh.note(["installer"], seen);
  if (failed.size) fresh.kept.push((x) => x.kind === "installer" && failed.has(x.name));
  return rows.length ? rows : undefined;
}
