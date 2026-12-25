// A real app-bundle release for the signal rows: real bundles (Info.plist files), real hook scripts, a stub brew, and the real program (src/cli.ts) as a child process.
// Nothing here reaches a network; the release is an open record (step run, the swap done), which the run finishes before it asks for the network.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plist = (ver: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.example</string><key>CFBundleShortVersionString</key><string>${ver}</string></dict></plist>\n`;

export interface Fix {
  t: string;
  config: string;
  state: string;
  app: string;
  staged: string;
  backup: string;
  owed: string;
  /** A file the hooks write: the version that serves, one line per restart, the commands, the after results, the notices. */
  f: (name: string) => string;
  read: (name: string) => string;
}

function bundle(dir: string, ver: string) {
  mkdirSync(join(dir, "Contents"), { recursive: true });
  writeFileSync(join(dir, "Contents", "Info.plist"), plist(ver));
}

const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

export function setup(): Fix {
  const t = mkdtempSync(join(tmpdir(), "oupdate-relsig-"));
  const apps = join(t, "apps");
  const state = join(t, "state");
  mkdirSync(apps, { recursive: true });
  mkdirSync(join(state, "appbundle", "example"), { recursive: true });
  const app = join(apps, "Example.app");
  const staged = join(apps, ".staged-oupdate-1.1.0");
  const backup = join(apps, "Example.app.oupdate-old-1.0.0");
  // The swap is done (the record says step run): the new bundle is in place, the old one lies at the backup name.
  bundle(app, "1.1.0");
  bundle(backup, "1.0.0");
  const f = (name: string) => join(t, name);
  // restart: writes the serving version, one line per restart; the old version's restart answers what old-restart-rc holds (default 0).
  script(f("restart"), `echo "$GATE_VERSION" >> "${f("restarts.log")}"\nif [ "$GATE_VERSION" = 1.0.0 ] && [ -f "${f("old-restart-rc")}" ]; then rc=$(cat "${f("old-restart-rc")}"); [ "$rc" = 0 ] || exit "$rc"; fi\necho "$GATE_VERSION" > "${f("serving")}"`);
  // command: the new version says it runs and then waits to be killed; the old version passes.
  script(f("command"), `if [ "$GATE_VERSION" = 1.1.0 ]; then echo started > "${f("command-new-started")}"; exec sleep 600; fi\necho "$GATE_VERSION" >> "${f("command-old.log")}"`);
  script(f("before"), `echo before >> "${f("before.log")}"`);
  script(f("after"), `echo "$GATE_RESULT" >> "${f("after.log")}"`);
  script(f("notify"), `echo "$*" >> "${f("notices.log")}"`);
  script(f("brew"), `case "$1" in --prefix) echo "${t}";; *) case "$*" in *--json*) echo '{"formulae":[],"casks":[]}';; esac;; esac`);
  const config = f("config.json");
  writeFileSync(
    config,
    JSON.stringify({
      apply: {
        stateDir: state,
        brew: f("brew"),
        npm: null,
        notify: [f("notify")],
        appBundles: [{ name: "example", app, repo: "owner/example", asset: "x", stageOnly: true, release: { before: [f("before")], restart: [f("restart")], command: [f("command")], after: [f("after")], timeoutSec: 60 } }],
      },
    }),
  );
  const rec = { v: 1, entry: "example", app, from: "1.0.0", to: "1.1.0", backup, staged, failed: join(apps, ".failed-oupdate-1.1.0"), step: "run", attempts: 0, afterOwed: true };
  writeFileSync(join(state, "appbundle", "example", "release.json"), JSON.stringify(rec));
  writeFileSync(f("serving"), "1.0.0\n");
  return { t, config, state, app, staged, backup, owed: join(state, "appbundle", "example", "release-owed.json"), f, read: (n) => (existsSync(f(n)) ? readFileSync(f(n), "utf8") : "") };
}

/** The real program: the same entry a scheduled job runs. */
export function spawnApply(fix: Fix): ReturnType<typeof Bun.spawn> {
  return Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli.ts"), "host", "--apply", "--config", fix.config, "--host", "hosta"], {
    env: { ...process.env, HOME: fix.t },
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Waits for a file the child writes (no sleep as a measure); the limit fails with what was waited for. */
export async function waitFor(what: string, ok: () => boolean, limitMs = 90_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`waited ${limitMs} ms for ${what}`);
    await Bun.sleep(50);
  }
}

/** The exit code of the child; a child that does not end in the limit fails with what it was waited for. */
export async function exitOf(p: ReturnType<typeof Bun.spawn>, what: string, limitMs = 90_000): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`waited ${limitMs} ms for ${what}`)), limitMs)));
  try {
    return await Promise.race([p.exited, limit]);
  } finally {
    clearTimeout(timer);
  }
}
