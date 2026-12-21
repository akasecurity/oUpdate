// What happens to a cask whose app has a process running from it (config runningApps, inPlaceCasks): the policy of one cask, and the argv of each
// way an app is quit or started. oUpdate itself never kills an app: a stop is the app's own quit or the launchd job's unload, and a timeout is a failure.
// But every command here runs with a time bound, and the exec layer ends a command that outlives it together with its child processes: a stop, start,
// probe or health command must return at once (open -a, an osascript quit, launchctl), never stay in the foreground as the app's parent. A launchd bootout makes
// launchd itself signal the job (SIGTERM, then SIGKILL after its exit timeout): that is launchd's stop, not a signal from oUpdate.

import type { AppHow, ApplyConfig, RunningApp } from "./config.ts";

export interface AppPolicy {
  policy: "wait" | "in-place" | "restart";
  /** The runningApps entry, when there is one. */
  entry?: RunningApp;
}

/**
 * The policy of a cask: its runningApps entry, else in-place when inPlaceCasks names it (or "*" does), else wait. An entry is more specific than "*", so a
 * wait or restart entry beats it; a cask in inPlaceCasks and in runningApps with another policy is refused at load.
 */
export function appPolicy(cfg: Pick<ApplyConfig, "runningApps" | "inPlaceCasks">, cask: string): AppPolicy {
  const entry = cfg.runningApps.find((r) => r.cask === cask);
  if (entry) return { policy: entry.policy, entry };
  if (cfg.inPlaceCasks.includes("*") || cfg.inPlaceCasks.includes(cask)) return { policy: "in-place" };
  return { policy: "wait" };
}

/** The argv of one stop or start form, for the user domain of this uid (a user's apps: no system domain, no sudo). */
export function howArgv(how: AppHow, role: "stop" | "start", uid: number): string[] {
  if (Array.isArray(how)) return [...how];
  if ("app" in how) return role === "stop" ? ["/usr/bin/osascript", "-e", `tell application "${how.app}" to quit`] : ["/usr/bin/open", "-a", how.app];
  const target = `gui/${uid}/${how.launchd}`;
  if (role === "stop") return ["/bin/launchctl", "bootout", target];
  // A plain kickstart, never -k: -k would kill a job that is still running (a stop that failed leaves it loaded).
  return how.bootstrap !== undefined ? ["/bin/launchctl", "bootstrap", `gui/${uid}`, how.bootstrap] : ["/bin/launchctl", "kickstart", target];
}

/**
 * Where each app of a cask is installed, from brew info's artifacts: brew's own resolved `target` (it follows a rename and the configured appdir), else
 * the app's rename target (`["Src.app", {"target": "Name.app"}]`, an absolute one as is), else its name, under /Applications.
 */
export function caskAppPaths(artifacts: unknown[]): string[] {
  const out: string[] = [];
  for (const a of artifacts) {
    if (!a || typeof a !== "object" || !Array.isArray((a as { app?: unknown }).app)) continue;
    const list = (a as { app: unknown[] }).app;
    const names = list.filter((n): n is string => typeof n === "string");
    const resolved = (a as { target?: unknown }).target;
    if (names.length === 1 && typeof resolved === "string" && resolved.startsWith("/")) {
      out.push(resolved);
      continue;
    }
    const rename = list.find((x): x is { target: string } => !!x && typeof x === "object" && typeof (x as { target?: unknown }).target === "string")?.target;
    if (names.length === 1 && rename) out.push(rename.startsWith("/") ? rename : `/Applications/${rename}`);
    else out.push(...names.map((n) => `/Applications/${n}`));
  }
  return out.map((p) => p.replace(/\/+$/, ""));
}

/** The apps of a cask an `{"app": name}` stop quits: those whose installed bundle is `<name>.app` (or `name`, when it already ends in .app). */
export function appsNamed(apps: string[], name: string): string[] {
  const want = name.endsWith(".app") ? name : `${name}.app`;
  return apps.filter((p) => p.slice(p.lastIndexOf("/") + 1) === want);
}
