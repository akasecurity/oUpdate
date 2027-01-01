// `oupdate deploy --hosts a,b,c --ref TAG [--config FILE] [--dir DIR] [--repo URL] [--dry-run]` (OUP-577): rolls oUpdate to a release tag on several Macs over the caller's own ssh.
// Hosts come from the caller's ~/.ssh/config and nothing else; they are visited in order, the first is the canary, a failure stops the run. It never copies a key and
// writes a host's config.json only with --config. macOS ssh hosts can drop the remote exit status, so every remote script ends with `&& echo __RC0__` and success is that line.

import { readFileSync } from "node:fs";

export const DEPLOY_USAGE = "usage: oupdate deploy --hosts a,b,c --ref vX.Y.Z [--config FILE] [--dir DIR (default oupdate, under the remote home)] [--repo URL] [--dry-run]";
const DEFAULT_REPO = "https://github.com/akasecurity/oupdate.git";
export const OK_MARK = "__RC0__";
/** Printed by the roll once the clone has been reset to the tag: only then is there anything to put back. */
export const RESET_MARK = "__RESET__";
const SHA_RE = /^[0-9a-f]{40}$/;

export interface DeployArgs {
  hosts: string[];
  ref: string;
  config?: string;
  dir: string;
  repo: string;
  dryRun: boolean;
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const TAG_RE = /^v?\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?$/;
/** A relative folder: the first name may start with one dot and a letter or digit (~/.oupdate/app); every later name starts with a letter or digit. */
const DIR_RE = /^(?:\.?[A-Za-z0-9])[A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const REPO_RE = /^(?:https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9._\/-]+|git@[A-Za-z0-9][A-Za-z0-9.-]*:[A-Za-z0-9._\/-]+)$/;

export function parseDeployArgs(argv: string[]): DeployArgs {
  const o: DeployArgs = { hosts: [], ref: "", dir: "oupdate", repo: DEFAULT_REPO, dryRun: false };
  const val = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value\n${DEPLOY_USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--hosts") o.hosts = val(i++, a).split(",");
    else if (a === "--ref") o.ref = val(i++, a);
    else if (a === "--config") o.config = val(i++, a);
    else if (a === "--dir") o.dir = val(i++, a);
    else if (a === "--repo") o.repo = val(i++, a);
    else throw new Error(`unknown option ${a}\n${DEPLOY_USAGE}`);
  }
  if (!o.hosts.length) throw new Error(`--hosts is required\n${DEPLOY_USAGE}`);
  for (const h of o.hosts) if (!HOST_RE.test(h)) throw new Error(`--hosts: "${h}" is not an ssh host name (letters, digits, . _ - and one user@ prefix; no part starts with -)`);
  if (new Set(o.hosts).size !== o.hosts.length) throw new Error("--hosts names a host twice");
  if (!TAG_RE.test(o.ref)) throw new Error(`--ref must be a release tag such as v1.2.3 (got "${o.ref}"): a branch or a sha is not rolled`);
  if (!DIR_RE.test(o.dir) || o.dir.split("/")[0]!.toLowerCase() === ".git") throw new Error("--dir must be a relative folder under the remote home (names start with a letter or digit, the first may start with one dot: no ., .. or .git)");
  if (!REPO_RE.test(o.repo)) throw new Error("--repo must be an https or git@ clone address");
  return o;
}

export interface SshResult {
  out: string;
}
/** Runs one remote command on a host; `stdin` is sent to it. Never receives a secret on the command line. */
export type Ssh = (host: string, command: string, stdin?: string) => Promise<SshResult>;

export interface DeployIo {
  out: (line: string) => void;
  ssh: Ssh;
  readConfig?: (path: string) => string;
}

const q = (s: string) => `'${s}'`;
/**
 * A non-interactive ssh login often carries neither Homebrew's bin folders nor bun.sh's `~/.bun/bin` on PATH, where both
 * install bun (OUP-709). Every script the deploy runs — preflight, roll, put-back, verify, config — adds these folders to
 * the end of the PATH it was given: the login PATH's own bun stays the one used, and a bun missing from it is still found
 * where it is installed. Only these commands see the wider PATH; the host's own login is untouched.
 */
export const BUN_PATH = 'export PATH="$PATH:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin"; ';
const ok = (r: SshResult) => r.out.split("\n").some((l) => l.trim() === OK_MARK);
const tail = (r: SshResult, n = 12) => r.out.split("\n").filter((l) => l.trim() && l.trim() !== OK_MARK && l.trim() !== RESET_MARK).slice(-n);

/**
 * Stops a remote script before it changes anything when a `host --apply` run is live: exit 1, no marker. The pattern must not match the text of a script
 * this tool sends while that script's local ssh client is alive and the check runs: the client's argv would match, so the config step (the one script that
 * runs while this check does and carries the apply command) spells it `--a"pply"`. `verifyCmd` does spell it out and does match the pattern, but only while
 * its own ssh client lives; hosts are rolled one at a time, so no check runs then. A second deploy on the same Mac at the same moment would stop safely.
 * The line says only that an apply started; the caller's own message says what was and was not changed.
 */
export const APPLY_STARTED = "a host --apply run started";
const NO_APPLY = `if pgrep -f 'cli.ts host [-]-apply' >/dev/null; then echo "${APPLY_STARTED}"; exit 1; fi; `;

export const preflightCmd = (a: DeployArgs) =>
  BUN_PATH +
  `D="$HOME/${a.dir}"; ` +
  `echo "PRE bun=$(bun --version 2>/dev/null || echo missing)"; ` +
  `if [ -d "$D/.git" ] && [ -f "$D/src/cli.ts" ]; then echo "PRE dir=clone"; echo "PRE before=$(git -C "$D" rev-parse HEAD 2>/dev/null)"; if S=$(git -C "$D" status --porcelain --untracked-files=no 2>&1); then if [ -z "$S" ]; then echo "PRE dirty=0"; else echo "PRE dirty=1"; fi; else echo "PRE dirty=err"; fi; ` +
  `if [ -n "$(git -C "$D" ls-remote --tags origin ${q(`refs/tags/${a.ref}`)} 2>/dev/null)" ]; then echo "PRE tag=found"; else echo "PRE tag=missing"; fi; ` +
  `elif [ -e "$D" ]; then echo "PRE dir=other"; echo "PRE before=none"; echo "PRE tag=unchecked"; ` +
  `else echo "PRE dir=new"; echo "PRE before=none"; ` +
  `if [ -n "$(git ls-remote --tags ${q(a.repo)} ${q(`refs/tags/${a.ref}`)} 2>/dev/null)" ]; then echo "PRE tag=found"; else echo "PRE tag=missing"; fi; fi; ` +
  `if pgrep -f 'cli.ts host [-]-apply' >/dev/null; then echo "PRE apply=live"; else echo "PRE apply=idle"; fi; ` +
  `echo ${OK_MARK}`;

export const rollCmd = (a: DeployArgs) =>
  `set -e; ${BUN_PATH}${NO_APPLY}D="$HOME/${a.dir}"; [ -d "$D/.git" ] || git clone ${q(a.repo)} "$D"; cd "$D"; git fetch --tags --force origin; ` +
  `git reset --hard ${q(`refs/tags/${a.ref}`)}; echo ${RESET_MARK}; bun install --frozen-lockfile && echo ${OK_MARK}`;

/** `sha` is a 40-hex commit the preflight read: it is checked again here, so no other text reaches the remote shell. */
export const backCmd = (a: DeployArgs, sha: string) => {
  if (!SHA_RE.test(sha)) throw new Error(`not a commit: ${sha}`);
  return `set -e; ${BUN_PATH}cd "$HOME/${a.dir}"; git reset --hard ${sha}; bun install --frozen-lockfile && echo ${OK_MARK}`;
};

export const verifyCmd = (a: DeployArgs) => `set -e; ${BUN_PATH}cd "$HOME/${a.dir}"; bun src/cli.ts host --apply --dry-run && echo ${OK_MARK}`;

export const configCmd = (a: DeployArgs) =>
  `set -e; ${BUN_PATH}${NO_APPLY}umask 077; C="$HOME/.config/oupdate"; mkdir -p "$C"; N="$C/config.json.new-$$"; trap 'rm -f "$N"' EXIT; cat > "$N"; ` +
  `(cd "$HOME/${a.dir}" && bun src/cli.ts host --a"pply" --dry-run --config "$N"); ` +
  `if [ -f "$C/config.json" ]; then cp "$C/config.json" "$C/config.json.bak-$(date +%Y%m%d%H%M%S)"; fi; mv "$N" "$C/config.json" && echo ${OK_MARK}`;

interface Pre {
  bun: string;
  before: string;
  apply: string;
  tag: string;
  dir: string;
  dirty: string;
}
const parsePre = (r: SshResult): Pre | undefined => {
  if (!ok(r)) return undefined;
  const g = (k: string) => r.out.match(new RegExp(`^PRE ${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
  return { bun: g("bun"), before: g("before"), apply: g("apply"), tag: g("tag"), dir: g("dir"), dirty: g("dirty") };
};

/** Returns the problem that stops a host, or undefined when the preflight says it can start. */
const problem = (p: Pre | undefined): string | undefined => {
  if (!p) return "ssh failed or the preflight did not finish (host unreachable, or a login that prints before the command)";
  if (p.bun === "missing") return "bun was not found on the PATH of a non-interactive ssh login, nor in ~/.bun/bin, /opt/homebrew/bin or /usr/local/bin, which these commands also look in";
  if (p.dir === "other") return "the folder exists but is not an oUpdate clone (no .git and src/cli.ts): choose another --dir";
  if (p.before !== "none" && !SHA_RE.test(p.before)) return "the current commit could not be read (git rev-parse HEAD)";
  if (p.dir === "clone" && p.dirty === "1") return "the clone has uncommitted changes to tracked files (deploy resets it hard): commit, stash or discard them first";
  if (p.dir === "clone" && p.dirty !== "0") return "`git status` failed or printed no answer on the clone, so it cannot be shown clean";
  if (p.apply === "live") return "a `host --apply` run is live on this host";
  if (p.tag !== "found") return "the tag is not on the remote this host pulls from";
  return undefined;
};

export async function deployMain(a: DeployArgs, io: DeployIo): Promise<number> {
  let configText: string | undefined;
  if (a.config) {
    try {
      configText = (io.readConfig ?? ((p) => readFileSync(p, "utf8")))(a.config);
    } catch (e) {
      io.out(`deploy stopped: cannot read --config ${a.config}: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }
  const pre = async (h: string) => parsePre(await io.ssh(h, preflightCmd(a)));
  if (a.dryRun) {
    let bad = 0;
    for (const h of a.hosts) {
      const p = await pre(h);
      const why = problem(p);
      if (why) {
        bad++;
        io.out(`PLAN ${h}: BLOCKED: ${why}`);
        continue;
      }
      io.out(`PLAN ${h}${h === a.hosts[0] ? " (canary)" : ""}: bun ${p!.bun}; now ${p!.before === "none" ? "no clone yet (would clone)" : p!.before}; target ${a.ref}; would: fetch tags, reset to ${a.ref}, bun install --frozen-lockfile${configText !== undefined ? ", replace config.json (old one kept)" : ""}, host --apply --dry-run${configText !== undefined ? "" : "; config.json untouched"}`);
    }
    io.out(bad ? `dry run: ${bad} of ${a.hosts.length} hosts blocked; nothing was changed` : `dry run: every host can start; nothing was changed`);
    return bad ? 1 : 0;
  }
  const done: string[] = [];
  for (const h of a.hosts) {
    const stop = (msg: string) => {
      io.out(`ROLL_FAIL ${h}: ${msg}`);
      const left = a.hosts.slice(a.hosts.indexOf(h) + 1);
      io.out(`deploy stopped at ${h}. done: ${done.join(", ") || "none"}. untouched: ${left.join(", ") || "none"}`);
      return 1;
    };
    const p = await pre(h);
    const why = problem(p);
    if (why) return stop(why);
    const before = p!.before;
    const revert = before === "none" ? "there was no earlier clone, so nothing to put back to" : `to put it back: ssh ${h} ${q(backCmd(a, before))}`;
    const roll = await io.ssh(h, rollCmd(a));
    if (!ok(roll)) {
      for (const l of tail(roll)) io.out(`  ${h}: ${l}`);
      const reset = roll.out.split("\n").some((l) => l.trim() === RESET_MARK);
      if (!reset) return stop(roll.out.includes(APPLY_STARTED) ? "a host --apply run started; the clone was not changed" : "the fetch or the reset failed; the clone was not changed (on a new host a partly cloned folder may remain)");
      if (before === "none") return stop("the install failed on a fresh clone; there was no earlier commit to return to");
      const back = await io.ssh(h, backCmd(a, before));
      io.out(`  ${h}: ${ok(back) ? `put back to ${before}` : `could NOT put back to ${before}; ${revert}`}`);
      return stop("the install failed");
    }
    // The config goes in before the check, so a new Mac (no config yet) is checked against the config it is given.
    if (configText !== undefined) {
      const c = await io.ssh(h, configCmd(a), configText);
      for (const l of tail(c)) io.out(`  ${h}: ${l}`);
      if (!ok(c) && c.out.includes(APPLY_STARTED)) return stop(`a host --apply run started before the config step; config.json is unchanged and the host is left at ${a.ref}; ${revert}`);
      if (!ok(c)) return stop(`the config did not pass \`host --apply --dry-run --config\` on the host; config.json is unchanged and the host is left at ${a.ref}; ${revert}`);
    }
    const ver = await io.ssh(h, verifyCmd(a));
    for (const l of tail(ver)) io.out(`  ${h}: ${l}`);
    if (!ok(ver)) return stop(`left at ${a.ref} for inspection; ${revert}`);
    io.out(`ROLL_OK ${h}: ${before} -> ${a.ref}`);
    io.out(`  schedule (the host's owner installs it as root): ssh ${h} '${BUN_PATH}cd ~/${a.dir} && bun src/cli.ts host --launchd-plist --label LABEL --user USER --at HH:MM --app ~/${a.dir}'`);
    done.push(h);
  }
  io.out(`deploy done: ${done.join(", ")}. The key stays on each host: run \`oupdate setup\` there.`);
  return 0;
}

/** The real ssh: BatchMode, no tty, stdin forwarded; stdout and stderr merged for the report. */
export const sshWith = (bin: string): Ssh => async (host, command, stdin) => {
  const p = Bun.spawn([bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", host, command], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { out: o + e };
};
export const realSsh: Ssh = sshWith("ssh");
