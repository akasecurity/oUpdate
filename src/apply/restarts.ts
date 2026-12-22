// Restart the launchd service of every package this run upgraded, ported from step 7 of
// the previous updater's brew phase. Without it brew swaps the binary on disk while the running daemon
// stays on the old one until a reboot. A deferred service (config) is never restarted here: the
// stale-keg check hands it to its idle waiter. Only a service that actually restarted is listed as
// restarted; one that could not be is "FAILED to restart", never dropped.
//
// The label: Homebrew's canonical sh.brew.<formula> when its plist exists, else the legacy
// homebrew.mxcl.<formula>. A system daemon restarts through the restart helper when it allows the
// package, else `sudo -n launchctl kickstart` (fails at once rather than wait on a password). The
// config's labelRestart comes first: "skip" leaves the label to its owner, an owner command is
// started detached with the label appended, and "kickstart" takes the normal path, as for a label
// not listed. staleKegUnlisted "report" applies here too: a label with a plist not in labelRestart is reported only.
// A staleOwners label comes before all of these: it is left to the stale-keg check, which queues it for the idle waiter.

import { helperTimeoutLine, liveHelperFor, isStopping, LOG_ONLY, stillRunningAfterTimeout, type Exec } from "./exec.ts";
import { basename } from "node:path";
import type { RestartHelper } from "./config.ts";
import type { LabelRestart } from "./kegs.ts";
import type { DeferredService } from "./waiter.ts";
import { matchOwner, type StaleOwner } from "./owner-waiter.ts";
import { gatedDeferredScript, restartGate, tailscaleOwned } from "./restart-gate.ts";
import { BUSY_TIMEOUT_MS } from "./tailscale-sweep.ts";

export interface RestartEnv {
  exec: Exec;
  /** Runs the restart helper, returning its timeout instead of stopping the phase (the run's `exec` throws). Defaults to `exec`. */
  restartExec?: Exec;
  exists(path: string): Promise<boolean>;
  spawnDetached(argv: string[], stderrFile: string): Promise<number>;
  home: string;
  uid: number;
  /** Waits (the grace after a timed-out helper's kill); a real timer by default. */
  sleep?(ms: number): Promise<void>;
}

export async function restartUpgraded(
  env: RestartEnv,
  upgraded: string[],
  o: {
    deferred: DeferredService[]; helper?: RestartHelper; labelRestart?: LabelRestart; staleKegUnlisted?: "kickstart" | "report"; detachedLog: string; into?: string[];
    staleOwners?: StaleOwner[];
    /** The busy gate (restart-gate.ts): asked right before a Tailscale daemon's restart, or by the deferred script after its delay. */
    busyGate?: readonly string[];
    /** The rollback's restart: never held by the busy gate. */
    ungated?: boolean;
    /** The bound on a deferred restart's busy check (default the busy check's own, 60 s). */
    busyTimeoutSec?: number;
    /** Filled with each label handed to its owner command (label → command name), for the stale-keg check. */
    ownerHanded?: Map<string, string>;
    /** Packages whose helper is still running as root after its bound (last path segment of the package → pid): filled here, read by the stale-keg step and the restored phase. */
    helperRunning?: Map<string, number>;
    /** The run's log: a helper that passed its bound is named there. */
    log?: string[];
    /** Filled with the launchd target (domain/label) of each daemon restarted now and ok (a kickstart, or the helper, that answered 0), for the release check's owner restart. */
    restartedTargets?: Set<string>;
    /** The pid each target recorded by the stale-keg step ran before its restart (kegs.ts): the check's "a new pid" test. */
    restartedPids?: Map<string, string>;
    /** Filled with the launchd target of each daemon whose restart this run scheduled for later (detached): the stale-keg step never records a restart of one, its delayed restart is still to come. */
    deferredTargets?: Set<string>;
    /** A host whose daemon runs from a root copy (apply.tailscaleRootCopy): tailscale is never restarted here, by any path (the root step restarts the copy). */
    rootCopy?: boolean;
  },
): Promise<string[]> {
  // `into`: the caller's list, filled as each restart is made, so a stop part-way keeps them.
  const out: string[] = o.into ?? [];
  const daemons = "/Library/LaunchDaemons";
  const agents = `${env.home}/Library/LaunchAgents`;
  for (const pkg of upgraded) {
    // A stop starts nothing new, a delayed detached restart included.
    if (isStopping()) {
      out.push(`${pkg}(not restarted: oupdate is stopping)`);
      continue;
    }
    if (o.rootCopy && pkg.split("/").at(-1) === "tailscale") {
      out.push(`${pkg}(not restarted: this host runs its daemon from a root copy)`);
      continue;
    }
    // A deferred service by its name, or by a `label` it lists that is the label this restart would act on (sh.brew.<pkg> or homebrew.mxcl.<pkg>: a formula whose name differs from the entry's).
    const d = o.deferred.find((s) => s.name === pkg.split("/").at(-1) || s.label?.some((l) => l === `sh.brew.${pkg}` || l === `homebrew.mxcl.${pkg}`));
    if (d) {
      out.push(`${pkg}(${(await env.exists(d.holdFile)) ? "on hold, not restarted" : "deferred to idle waiter"})`);
      continue;
    }
    const canon = `sh.brew.${pkg}`;
    const label = (await env.exists(`${daemons}/${canon}.plist`)) || (await env.exists(`${agents}/${canon}.plist`)) ? canon : `homebrew.mxcl.${pkg}`;
    // A label whose restart belongs to its owner (config labelRestart): before the helper and kickstart.
    // Only for a label whose plist exists: without one there is no service, as before.
    const hasPlist = (await env.exists(`${daemons}/${label}.plist`)) || (await env.exists(`${agents}/${label}.plist`));
    // A staleOwners label is restarted only at an idle moment: the stale-keg check queues it for the waiter.
    if (hasPlist && matchOwner(o.staleOwners, label)) {
      out.push(`${pkg}(waiting for idle restart)`);
      continue;
    }
    const policy = hasPlist && Object.hasOwn(o.labelRestart ?? {}, label) ? o.labelRestart![label] : undefined;
    if (policy === "skip") {
      out.push(`${pkg}(restart left to its owner)`);
      continue;
    }
    // staleKegUnlisted "report": labelRestart is an allow list, so an unlisted label is reported only.
    if (hasPlist && policy === undefined && o.staleKegUnlisted === "report") {
      out.push(`${pkg}(reported only, not on the restart list)`);
      continue;
    }
    // The busy gate, right before anything below restarts the daemon now (an owner command, the helper, a kickstart); a deferred restart asks in its script instead.
    const gate = o.ungated ? undefined : o.busyGate;
    const ownerCommand = policy !== undefined && policy !== "kickstart";
    if (hasPlist && (ownerCommand || !o.helper?.detached?.includes(pkg))) {
      const why = await restartGate(env.exec, gate, label);
      if (why) {
        o.log?.push(`  ${pkg}: host busy (${why}) — ${label} not restarted, left to its release check's owner restart`);
        out.push(`${pkg}(busy, not restarted)`);
        continue;
      }
    }
    if (ownerCommand) {
      const by = basename(policy[0] ?? "");
      try {
        // Not waited for, with the label as its last argument.
        await env.spawnDetached([...policy, label], o.detachedLog);
        out.push(`${pkg}(handed to ${by})`);
        o.ownerHanded?.set(label, by);
      } catch {
        out.push(`${pkg}(FAILED: handoff to ${by})`);
      }
      continue;
    }
    const h = o.helper;
    // The run's helperRunning map is keyed by the last path segment (a tap-qualified name `user/tap/foo` is `foo`), as its other readers key it.
    const hkey = pkg.split("/").at(-1)!;
    // One lookup, kept: the helper may exit between two.
    const live = liveHelperFor(o.helperRunning, hkey);
    if (h?.detached?.includes(pkg)) {
      // A restart that would cut this run's own connection: later, detached, through the helper.
      if (!(await env.exists(`${daemons}/${label}.plist`))) {
        out.push(`${pkg}(FAILED: no launchd plist for ${label})`);
      } else if (!(await env.exists(h.path))) {
        out.push(`${pkg}(FAILED: ${h.path} missing)`);
      } else if (live) {
        // The deferred helper would run beside the one still running as root.
        o.log?.push(`  ${basename(h.path)} for ${live.key === hkey ? pkg : live.key} is still running (pid ${live.pid}) — the deferred restart is not scheduled`);
        out.push(`${pkg}(FAILED to restart, helper pid ${live.pid} still running)`);
      } else {
        try {
          // Fixed script; the helper and package are positional arguments, never spliced in.
          const bound = Math.max(1, Math.round(o.busyTimeoutSec ?? BUSY_TIMEOUT_MS / 1000));
          await env.spawnDetached(
            gate?.length && tailscaleOwned(label)
              ? ["/bin/sh", "-c", gatedDeferredScript(h.delaySec ?? 60, bound), h.path, pkg, ...gate]
              : ["/bin/sh", "-c", `sleep ${h.delaySec ?? 60}; exec sudo -n "$0" "$1"`, h.path, pkg],
            o.detachedLog,
          );
          o.deferredTargets?.add(`system/${label}`);
          out.push(`${pkg}(sys,deferred)`);
        } catch {
          out.push(`${pkg}(FAILED to restart)`);
        }
      }
      continue;
    }
    if (await env.exists(`${daemons}/${label}.plist`)) {
      let ok = false;
      if (h?.packages.includes(pkg)) {
        const running = live?.pid;
        if (live && running !== undefined) {
          // Its helper from earlier this run is still going: no second one alongside it.
          o.log?.push(`  ${basename(h.path)} for ${live.key === hkey ? pkg : live.key} is still running (pid ${running}) — not run again`);
          out.push(`${pkg}(FAILED to restart, helper pid ${running} still running)`);
          continue;
        }
        if (await env.exists(h.path)) {
          const argv = ["sudo", "-n", h.path, pkg];
          const hr = await (env.restartExec ?? env.exec)(argv, { ...(h.timeoutSec !== undefined ? { timeoutMs: h.timeoutSec * 1000 } : {}), ...LOG_ONLY });
          ok = hr.rc === 0 && !hr.timedOut && !hr.truncated;
          if (hr.timedOut || hr.truncated) {
            o.log?.push(helperTimeoutLine(argv, h.timeoutSec));
            // A helper under sudo runs as root: oupdate cannot kill it, and it may still finish.
            const alive = await stillRunningAfterTimeout(hr, env.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
            if (alive !== undefined) {
              o.log?.push(`  ${basename(h.path)} still running after its time bound (pid ${alive}) — oupdate cannot signal a root process, check ${label} once \`ps -g ${alive}\` shows it gone`);
              o.helperRunning?.set(hkey, alive);
              out.push(`${pkg}(FAILED to restart, helper pid ${alive} still running)`);
              continue;
            }
          }
        }
      } else ok = (await env.exec(["sudo", "-n", "launchctl", "kickstart", "-k", `system/${label}`])).rc === 0;
      if (ok) o.restartedTargets?.add(`system/${label}`);
      out.push(`${pkg}(${ok ? "sys" : "FAILED to restart"})`);
    } else if (await env.exists(`${agents}/${label}.plist`)) {
      const ok = (await env.exec(["launchctl", "kickstart", "-k", `gui/${env.uid}/${label}`])).rc === 0;
      if (ok) o.restartedTargets?.add(`gui/${env.uid}/${label}`);
      out.push(`${pkg}(${ok ? "user" : "FAILED to restart"})`);
    }
  }
  return out;
}
