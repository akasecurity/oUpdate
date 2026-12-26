// A real git tap per test case, with brew faked through FormulaEnv. The package is
// example/tool/tool (the source fixtures' own tap, renamed).
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrewFormulaInfo } from "../../src/apply/formula.ts";
import type { TypeBEnv } from "../../src/apply/typeb.ts";

export const TAP = "example/tool";
export const PREBUILT = (v: string) => `https://github.com/example/tool/releases/download/v${v}/tool-darwin-arm64.tar.gz`;
/** A release asset whose name says neither source nor a platform: its kind is unknown. */
export const UNKNOWN = (v: string) => `https://github.com/example/tool/releases/download/v${v}/tool-${v}.tar.gz`;
export const SOURCE = (v: string) => `https://github.com/example/tool/archive/refs/tags/v${v}.tar.gz`;
export const APPROVE = "APPROVE\nno attack indicators found";
export const OFFICIAL = ["homebrew/core", "homebrew/cask"];
const root = mkdtempSync(join(tmpdir(), "oupdate-tap-"));
/** Call from afterAll in each test file that builds fixtures. */
export const cleanupFixtures = () => rmSync(root, { recursive: true, force: true });

/** A url written with the "const:" prefix is given as a constant; with "raw:" the text replaces the url line. */
const urlLine = (url: string) => (url.startsWith("const:") ? `SOURCE_URL = "${url.slice(6)}".freeze\n  url SOURCE_URL` : url.startsWith("raw:") ? url.slice(4) : `url "${url}"`);
export const rb = (url: string, version: string, extra = "") => `class Tool < Formula
  desc "tool"
  ${urlLine(url)}
  version "${version}"
  sha256 "${version === "1.0" ? "a".repeat(64) : "b".repeat(64)}"
${extra}
  def install
    bin.install "tool"
  end

  def post_install
    (var/"tool").mkpath
  end
end
`;

/** A fixture git call that outlives this is killed and reported, so a hang is a named failure and not a blank answer. */
export const GIT_TIMEOUT_MS = 15_000;

/** brew's own portable Ruby, the one the check runs in production, when this host has it (never run through brew itself). */
let portableRuby: string | undefined | null = null;
export const portableRubyPath = (): string | undefined => {
  if (portableRuby !== null) return portableRuby;
  // No brew on PATH (a CI runner): Bun.spawnSync throws on a missing executable, so look first and catch.
  let ruby: string | undefined;
  if (Bun.which("brew")) {
    try {
      const repo = Bun.spawnSync(["brew", "--repository"], { stdout: "pipe", stderr: "ignore" });
      if (repo.exitCode === 0) ruby = join(repo.stdout.toString().trim(), "Library", "Homebrew", "vendor", "portable-ruby", "current", "bin", "ruby");
    } catch {
      ruby = undefined;
    }
  }
  portableRuby = ruby && existsSync(ruby) ? ruby : undefined;
  return portableRuby;
};
/** A real Ruby for the Ripper program: brew's portable Ruby when the host has it, else the host's ruby. Never brew (a `brew ruby` would turn on brew's developer mode). */
export const realRuby = async (program: string, stdin: string) => {
  const ruby = portableRubyPath() ?? Bun.which("ruby");
  if (!ruby) throw new Error("these tests need a ruby on PATH");
  const p = Bun.spawn([ruby, "--disable-gems", "-e", program], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  const rc = await p.exited;
  const u = p.resourceUsage();
  lastRubyCpu = u?.cpuTime ? Number(u.cpuTime.total) / 1000 : Infinity; // microseconds, as a bigint
  return { rc, out };
};
let lastRubyCpu = Infinity;
/** The CPU milliseconds (user plus system) the Ruby process of the last realRuby call used: a bound on the work, which no host's load or speed stretches. */
export const rubyCpuMs = (): number => lastRubyCpu;

/**
 * One git call, hermetic: no user or system config, no auto gc or maintenance (a detached one can hold the output
 * pipe open), no prompts. A call that outlives `timeoutMs` is killed and says so (rc 124), never an empty answer.
 */
export function runGit(timeoutMs: number, dir: string, ...args: string[]) {
  // Drops only these inherited names (not git's whole local-env list): the repo, work tree, index and config injectors.
  const inherited = { ...process.env };
  for (const k of Object.keys(inherited)) if (/^GIT_(DIR|INDEX_FILE|WORK_TREE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(k)) delete inherited[k];
  const p = Bun.spawnSync(["git", "-C", dir, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], {
    stdin: "ignore",
    timeout: timeoutMs,
    env: {
      ...inherited,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
    },
  });
  const timedOut = p.exitedDueToTimeout === true;
  return { rc: timedOut ? 124 : (p.exitCode ?? 1), out: p.stdout.toString(), err: timedOut ? `timed out after ${timeoutMs} ms` : p.stderr.toString() };
}

export const git = (dir: string, ...args: string[]) => runGit(GIT_TIMEOUT_MS, dir, ...args);

/** A fixture-building git step: it either worked or throws naming the command, so a failed step is never a blank head. */
export function mustGit(timeoutMs: number, dir: string, ...args: string[]) {
  const r = runGit(timeoutMs, dir, ...args);
  if (r.rc !== 0) throw new Error(`fixture git ${args.join(" ")} failed (rc ${r.rc}): ${r.err.trim()}`);
  return r;
}

export const OTHER: Record<string, BrewFormulaInfo> = {
  "openssl@3": { tap: "homebrew/core", full_name: "openssl@3" },
  xz: { tap: "homebrew/core", full_name: "xz" },
  "homebrew/core/xz": { tap: "homebrew/core", full_name: "xz" },
  "evil/tap/x": { tap: "evil/tap", full_name: "evil/tap/x" },
  helper: { tap: TAP, full_name: "example/tool/helper" },
  "example/tool/helper": { tap: TAP, full_name: "example/tool/helper" },
  toolx: { tap: TAP, full_name: "example/tool/toolx" },
  helper2: { tap: "other/tap", full_name: "other/tap/helper2" },
  "example/tool/openssl@3": { tap: TAP, full_name: "example/tool/openssl@3" },
};

export interface Fx {
  oldUrl?: string;
  newUrl?: string;
  oldExtra?: string;
  newExtra?: string;
  /** Extra changes committed with the old formula (the installed revision). */
  before?: (tap: string) => void;
  /** Extra changes committed with the new formula. */
  after?: (tap: string) => void;
  receipt?: "rev" | "none" | "unknown" | "head";
  runtimeDeps?: string[];
  infoDeps?: string[];
  rbPath?: string;
  artifact?: "prebuilt" | "source" | "unknown";
  /** `brew list --versions` output for the package (default "tool 1.0"). */
  installed?: string;
  /** The version `brew info` offers (default "1.1"). */
  newVersion?: string;
  /** `brew deps --installed --full-name` output, or an Error for a failed call. */
  deps?: string | Error;
  /** `brew outdated --quiet --formula <name>`: printed text, or an Error for a failed call. */
  outdated?: Record<string, string | Error>;
}

let n = 0;
export function fixture(f: Fx = {}) {
  const dir = join(root, `case-${++n}`);
  const tap = join(dir, "tap");
  mkdirSync(join(tap, "Formula"), { recursive: true });
  mustGit(GIT_TIMEOUT_MS, tap, "init", "-q");
  writeFileSync(join(tap, "Formula/tool.rb"), rb(f.oldUrl ?? PREBUILT("1.0"), "1.0", f.oldExtra));
  writeFileSync(join(tap, "Formula/helper.rb"), "class Helper < Formula\nend\n");
  f.before?.(tap);
  mustGit(GIT_TIMEOUT_MS, tap, "add", "-A");
  mustGit(GIT_TIMEOUT_MS, tap, "commit", "-qm", "old");
  const oldRev = mustGit(GIT_TIMEOUT_MS, tap, "rev-parse", "HEAD").out.trim();
  writeFileSync(join(tap, "Formula/tool.rb"), rb(f.newUrl ?? PREBUILT("1.1"), "1.1", f.newExtra));
  f.after?.(tap);
  mustGit(GIT_TIMEOUT_MS, tap, "add", "-A");
  mustGit(GIT_TIMEOUT_MS, tap, "commit", "-qm", "new");
  const head = mustGit(GIT_TIMEOUT_MS, tap, "rev-parse", "HEAD").out.trim();
  const cellar = join(dir, "Cellar/tool");
  mkdirSync(join(cellar, "1.0"), { recursive: true });
  const rev = f.receipt === "none" ? undefined : f.receipt === "unknown" ? "deadbeef".repeat(5) : f.receipt === "head" ? head : oldRev;
  if (rev !== undefined) {
    const receipt: Record<string, unknown> = { source: { tap_git_head: rev } };
    if (f.runtimeDeps) receipt.runtime_dependencies = f.runtimeDeps.map((full_name) => ({ full_name }));
    writeFileSync(join(cellar, "1.0/INSTALL_RECEIPT.json"), JSON.stringify(receipt));
  }
  const env: TypeBEnv = {
    brewInfo: async (name) =>
      name === `${TAP}/tool`
        ? { ruby_source_path: f.rbPath ?? "Formula/tool.rb", dependencies: f.infoDeps ?? [], versions: { stable: f.newVersion ?? "1.1" }, urls: { stable: { url: f.newUrl ?? PREBUILT("1.1") } } }
        : OTHER[name],
    brew: async (args) => {
      const a = args.join(" ");
      if (a === `--repository ${TAP}`) return { rc: 0, out: `${tap}\n` };
      if (a === `list --versions ${TAP}/tool`) return f.installed === "" ? { rc: 1, out: "" } : { rc: 0, out: `${f.installed ?? "tool 1.0"}\n` };
      if (a === `deps --installed --full-name ${TAP}/tool`) return f.deps instanceof Error ? { rc: 1, out: "" } : { rc: 0, out: f.deps ?? "" };
      const m = a.match(/^outdated --quiet --formula (\S+)$/);
      if (m) {
        const v = f.outdated?.[m[1]!];
        return v instanceof Error ? { rc: 1, out: "" } : v ? { rc: 1, out: v } : { rc: 0, out: "" };
      }
      return { rc: 1, out: "" };
    },
    cellar: async () => cellar,
    readFile: async (p) => {
      const file = Bun.file(p);
      return (await file.exists()) ? file.text() : undefined;
    },
    git: async (d, args) => git(d, ...args),
    ruby: realRuby,
  };
  return { env, tap, head, oldRev };
}
