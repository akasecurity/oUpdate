import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { sudoOpt, sudoLookupDir, wrapperValueOpt, wrapStepCount } from "../src/install-closure.ts";
import { wrapStep } from "../src/wrap-step.ts";
import { lapTimer, ROW_TIMEOUT_MS } from "./machine-speed.ts";

// A line with a pipe after it holds what the same line without the pipe holds: a wrapper around `node -e "$x"` and an expansion in a script word's arguments
// were read by the unpiped reader only. The controls are piped lines that release, as the unpiped form does: they stay released.
const enc = new TextEncoder();
const map = (f: Record<string, string>): FileMap => new Map(Object.entries(f).map(([k, v]) => [k, enc.encode(v)]));
const held = (hook: string): string[] => {
  const base = { "package.json": JSON.stringify({ name: "x", version: "1", scripts: { postinstall: hook } }), "README.md": "a" };
  const o = { ...base, "sub/x.js": "1", "other/y.js": "1" };
  const n = { ...base, "sub/x.js": "changed()", "other/y.js": "changed()" };
  return prepass("npm", map(o), map(n)).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
};

describe("a piped line holds what the unpiped line holds", () => {
  test.each([
    // Fails on: stageEvalsExpansion, which reads the stage through stageCommand (LAUNCHER_PREFIX only): a wrapper outside that list leaves `cross-env` or `flock` as the command word.
    'cross-env NODE_ENV=x node -e "$x"',
    'setsid node -e "$x"',
    'ionice node -e "$x"',
    'doas node -e "$x"',
    'flock /tmp/l node -e "$x"',
    'caffeinate node -e "$x"',
    // Fails on: the same function, which checks the eval code word only: an expansion in a script word's arguments (a word with no `/`) is not read.
    'node build.js "$ENV"',
    'node --title "$x" x.js',
    'node -e 1 "$a"',
    'node -p 1 "$a"',
    'node -e 1 -x "$a"',
    'env node build.js "$ENV"',
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'bun build src/i.ts -e "$EXT" | cat',
    'npx node -e 1 | grep "$x"',
    'cross-env NODE_ENV=x node -e 1 | tee "$LOG"',
    'xargs echo "$a" | cat',
    'flock /tmp/l cat "$a" | cat',
    'cross-env NODE_ENV=x echo "$a" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line reads node -e inside a shell body, an eval and a substitution like a top-level stage", () => {
  // The shell-body rows: the piped line holds what the unpiped line holds.
  test.each([
    // Fails on: unreadableUnresolved, which checks the stages of the line only (shellStages(loose).stages.some(stageEvalsExpansion)): the body of sh -c is one word there, so a node -e in it is never a stage.
    `sh -c 'node -e "$x"'`,
    `bash -c "node -e \\"\\$x\\""`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // The substitution rows: the unpiped line releases today (substBodiesHazard, a separate row), so only the piped hold is asserted.
  test.each([
    // Fails on: the same call: a substitution body is in shellStages(loose).bodies, which it never reads, and in sh -c '...$(node -e "$x")' the body is read by neither.
    `echo $(node -e "$x")`,
    "echo `node -e \"$x\"`",
    `sh -c 'echo $(node -e "$x")'`,
  ])("%s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  // Pinned: eval holds every line (dispatchScriptStages), piped and unpiped, so these were never released.
  test.each([`eval 'node -e "$x"'`, `eval node -e '"$x"'`, `sh -c 'eval "node -e \\"\\$x\\""'`])("pinned: %s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    `sh -c 'node -e 1' | cat`,
    `echo $(node -e 1) | cat`,
    `sh -c 'echo "$a"' | cat`,
    `echo $(echo "$a") | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // The resolved variable is no expansion the scan cannot read: pinned to what the top-level stage does, whichever way that goes.
  test("control: a resolved $npm_package_name in a shell body is read like the top-level stage", () => {
    expect(held(`sh -c 'node -e "$npm_package_name"' | cat`)).toEqual(held(`node -e "$npm_package_name" | cat`));
  });
});

describe("the nested reader is as complete as the top-level one", () => {
  test.each([
    // Fails on: unreadableUnresolved, whose `!bare &&` guard skips the nested reading when the line is bare and ARITH_COMMAND matches it.
    `sh -c ' (( 1 )); node -e "$x"' | cat`,
    `sh -c 'node -e "$x"' | while (( i < 1 )); do cat; done`,
  ])("an arithmetic command beside the body does not release it: %s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    // Fails on: nestedEvalsExpansion, which reads the stage through stageCommand only and not unwrapEvalStage: the wrapper is the command word and is no shell.
    `xargs sh -c 'node -e "$0"'`,
    `cross-env A=1 sh -c 'node -e "$x"'`,
    `setsid sh -c 'node -e "$x"'`,
    `doas sh -c 'node -e "$x"'`,
    `flock /tmp/l sh -c 'node -e "$x"'`,
    `busybox sh -c 'node -e "$x"'`,
  ])("a wrapper before the shell: %s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([
    // Fails on: nestedEvalsExpansion, `ws[c + 1]` as the body: after -c come option words (`--`, `-x`) before the body.
    `sh -c -- 'node -e "$x"'`,
    `sh -c -x 'node -e "$x"'`,
    `sh -lc 'node -e "$x"'`,
    `bash -o pipefail -c 'node -e "$x"'`,
  ])("the -c body is picked past option words: %s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([`bash -o pipefail -c 'echo "$a"' | cat`])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line reads the wrappers the unpiped reader holds outside its lists", () => {
  test.each([
    // Fails on: unwrapEvalStage, which unwraps only WRAP_BINS and WRAPPER_SPEC: dotenv is in neither, so it stays the command word and no node -e is seen behind it.
    'dotenv -- node -e "$x"',
    'dotenv -e .env -- node -e "$x"',
    // Fails on: nestedEvalsExpansion, which reads a body only from a shell's -c: the text cross-env-shell, flock -c and env -S run as a line is never read.
    `cross-env-shell 'node -e "$x"'`,
    `cross-env-shell A=1 node -e '"$x"'`,
    `env -S 'node -e "$x"'`,
    `env --split-string='node -e "$x"'`,
    `flock -c 'node -e "$x"' /tmp/l`,
    `flock /tmp/l -c 'node -e "$x"'`,
    `flock --command 'node -e "$x"' /tmp/l`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    `dotenv -- node -e 1 | tee "$LOG"`,
    `dotenv -e .env -- echo "$a" | cat`,
    `flock -c 'echo "$a"' /tmp/l | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a wrapper stacked in front of flock -c or env -S does not release the piped line", () => {
  test.each([
    // Fails on: wrapperLineText, which stepped past the wrappers in front with unwrapEvalStage in one call: nohup, sudo, timeout and dotenv unwrapped the flock or env behind them too, so its -c or -S text was never read.
    `nohup flock /tmp/l -c 'node -e "$x"'`,
    `timeout 5 flock /tmp/l -c 'node -e "$x"'`,
    `sudo flock /tmp/l -c 'node -e "$x"'`,
    `dotenv -- flock /tmp/l -c 'node -e "$x"'`,
    `nohup sudo flock /tmp/l -c 'node -e "$x"'`,
    `nohup env -S 'node -e "$x"'`,
    `timeout 5 env -S 'node -e "$x"'`,
    `sudo env -S 'node -e "$x"'`,
    `dotenv -- env -S 'node -e "$x"'`,
    `nohup sudo env -S 'node -e "$x"'`,
    // Fails on: the env branch of wrapperLineText, which broke at the value of -u or -C (read as the command word) before it reached -S.
    `env -u FOO -S 'node -e "$x"'`,
    `env -C /tmp -S 'node -e "$x"'`,
    `nohup env -u FOO -S 'node -e "$x"'`,
    // Fails on: the flock branch, whose -c test matched the bare flag only: in a cluster (`-nc`) the next word is the command.
    `flock -nc 'node -e "$x"' /tmp/l`,
    `nohup flock -nc 'node -e "$x"' /tmp/l`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    `timeout 5 env echo "$a" | cat`,
    `sudo env -u FOO echo "$a" | cat`,
    `nohup flock -n /tmp/l echo "$a" | cat`,
    `nohup flock /tmp/l cat "$a" | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("env, command or builtin in a wrapper stack in front of cross-env-shell, flock -c or env -S does not release the piped line", () => {
  test.each([
    // Fails on: wrapperLineText's one-layer step, which stopped at `env` with no -S (it returned at the command word) and at `command` or `builtin` (no
    // wrapper the one-layer unwrap knows): the cross-env-shell text behind them was never read, where the all-layers step reached it.
    `nohup env cross-env-shell 'node -e "$x"'`,
    `nohup command cross-env-shell 'node -e "$x"'`,
    `sudo env FOO=1 cross-env-shell 'node -e "$x"'`,
    `timeout 5 builtin cross-env-shell 'node -e "$x"'`,
    `xargs env cross-env-shell 'node -e "$x"'`,
    // Fails on: the same step, which also stopped at a `command` or `builtin` in front of flock -c or env -S.
    `command env -S 'node -e "$x"'`,
    `builtin flock /tmp/l -c 'node -e "$x"'`,
    `nohup command -p flock /tmp/l -c 'node -e "$x"'`,
    `sudo builtin env -S 'node -e "$x"'`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    `nohup env FOO=1 echo "$a" | cat`,
    `sudo command echo "$a" | cat`,
    `nohup env cross-env-shell 'echo "$a"' | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("every two-wrapper stack in front of flock -c, env -S or cross-env-shell holds piped as it holds unpiped", () => {
  // Fails on: the same wrapper walk; before the env, command and builtin steps, 460 of these lines released piped while they held unpiped.
  test("the generated stacks", () => {
    const W = ["nohup", "sudo", "timeout 5", "dotenv --", "env", "env FOO=1", "command", "builtin", "exec", "time", "nice", "setsid", "cross-env A=1", "doas", "ionice", "stdbuf -o L", "xargs", "busybox", "chrt 1", "caffeinate", "arch"];
    const T = [`flock /tmp/l -c 'node -e "$x"'`, `env -S 'node -e "$x"'`, `cross-env-shell 'node -e "$x"'`];
    const released: string[] = [];
    for (const t of T)
      for (const a of ["", ...W])
        for (const b of a ? ["", ...W] : [""]) {
          const line = [a, b, t].filter(Boolean).join(" ");
          if (held(line).length > 0 && held(`${line} | cat`).length === 0) released.push(line);
        }
    expect(released).toEqual([]);
  });
});

describe("env's value options and command -v or -- in front of a wrapper line", () => {
  test.each([
    // Fails on: envTakesValue's option list in the one-layer walk: without -a, -P or a cluster ending in u, the value is read as the command word before -S.
    `env -a -S 'node -e "$x"'`,
    `env -P /bin -S 'node -e "$x"'`,
    `env -iu FOO -S 'node -e "$x"'`,
    // Fails on: the all-layers walk reading -P or -a's value like the one-layer walk: both then step over a cross-env-shell written after them.
    `nohup env -P cross-env-shell 'node -e "$x"'`,
    `nohup env -a cross-env-shell 'node -e "$x"'`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    // Fails on: the `--` skip in the command and builtin step: without it `--` stops the walk.
    `command -- env -S 'node -e "$x"' | cat`,
    `builtin -- flock /tmp/l -c 'node -e "$x"' | cat`,
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // `command -v` only names the word after it: the piped line runs nothing behind it.
  test("control: command -v env -S ... | cat stays released", () => {
    expect(held(`command -v env -S 'node -e "$x"' | cat`)).toEqual([]);
  });
});

describe("a node -e with an expansion inside a substitution or a shell body holds with no pipe too", () => {
  test.each([
    // Fails on: substBodiesHazard, which read each substitution body through stageHazard only: a `node -e "$x"` in a body is no hazard there, though the same stage on a line with a pipe held.
    `echo $(node -e "$x")`,
    "echo `node -e \"$x\"`",
    `x=$(node -e "$y")`,
    `: $(sh -c 'node -e "$x"')`,
    `sh -c 'echo $(node -e "$x")'`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([`echo $(node -e 1)`, `x=$(node -e 1)`, `echo $(echo "$a")`])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("the -c body is picked past option values and a lone dash", () => {
  test.each([
    // Fails on: nestedEvalsExpansion's body pick, which took the first word that is no option: `-` (a lone dash), `pipefail` (the value of -o), `extglob` (-O) and `+x` were taken as the body.
    `sh -c - 'node -e "$x"'`,
    `bash -c -o pipefail 'node -e "$x"'`,
    `bash -c -O extglob 'node -e "$x"'`,
    `bash -c +x 'node -e "$x"'`,
    // Fails on: shellOptValues, which takes one value per o or O in a flag group: `-xo` and `+xo` take pipefail, `-xO` takes extglob.
    `bash -c -xo pipefail 'node -e "$x"'`,
    `bash -c +xo pipefail 'node -e "$x"'`,
    `bash -c -xO extglob 'node -e "$x"'`,
    // Fails on: the same count on the -c word itself, whose o takes the word after it (`-co pipefail`, `-oc pipefail`).
    `bash -co pipefail 'node -e "$x"'`,
    `bash -oc pipefail 'node -e "$x"'`,
    // Fails on: the same function's shell-name test, which knew sh, bash, dash, zsh and ksh only.
    `ash -c 'node -e "$x"'`,
    `mksh -c 'node -e "$x"'`,
    `yash -c 'node -e "$x"'`,
    `fish -c 'node -e "$x"'`,
  ])("%s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([
    // Fails on: the option-aware pick alone, which after a `--` took the next word as the body even when it starts with a dash, and read no later word,
    // where the first-word pick read it.
    `bash -c -- -x 'node -e "$x"'`,
    `bash -c -- -o 'node -e "$x"'`,
    `bash -c -x -- -e 'echo $(node -e "$x")'`,
  ])("a dash word after --: %s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([
    `sh -c - 'echo "$a"' | cat`,
    `bash -c +x 'echo "$a"' | cat`,
    `bash -c -O extglob 'echo "$a"' | cat`,
    `mksh -c 'echo "$a"' | cat`,
    `bash -c -xo pipefail 'echo "$a"' | cat`,
    `bash -co pipefail 'echo "$a"' | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line unwraps a package runner in front of node like the unpiped line", () => {
  test.each([
    // Fails on: unwrapEvalStage, which unwraps WRAP_BINS, WRAPPER_SPEC and dotenv only: npx, bunx, pnpx and the exec subcommands of npm and pnpm stay the command word, so no node is seen behind them.
    'npx node build.js "$ENV"',
    'bunx node -e "$x"',
    'pnpx node -e "$x"',
    'npm exec -- node -e "$x"',
    'pnpm exec node -e "$x"',
    'pnpm dlx node -e "$x"',
    'yarn exec node -e "$x"',
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'npx node -e 1 | tee "$LOG"',
    'pnpm exec echo "$a" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line reads an expansion in a script word's arguments like the unpiped line", () => {
  test.each([
    // Fails on: stageEvalsExpansion, whose script-argument branch skipped a word with a `/` (`"$A/b"`), a flag word (`--mode="$ENV"`) and every bun script.
    'node build.js --mode="$ENV"',
    'node build.js "$A/b"',
    'bun build.js "$ENV"',
    'bun build.js --mode="$ENV"',
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'node build.js | tee "$LOG"',
    'bun build src/i.ts -e "$EXT" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("an env -S, flock -c or sudo option a cluster or a prefix hides still holds the piped line", () => {
  test.each([
    // Fails on: wrapperLineWalk and unwrapEvalStage, which read -S only as the whole word or with the string attached (`-S`, `-Sstring`): a cluster ending in S
    // (-iS, -vS) is a flag group whose last letter takes the string, as the host's env runs `env -iS 'echo ok'`.
    `env -iS 'node -e "$x"'`,
    `env -vS 'node -e "$x"'`,
    `env -iS'node -e "$x"'`,
    // Fails on: wrapperLineWalk, which returned only the -S string: env appends the words after it as arguments of the command the string names
    // (`env -S cross-env-shell 'node -e "$x"'` runs cross-env-shell with the line as its argument).
    `env -P /bin -S cross-env-shell 'node -e "$x"'`,
    `env -S cross-env-shell 'node -e "$x"'`,
    // Fails on: the same walks, which knew --split-string, --unset, --chdir and flock's --command only by their full names; GNU getopt_long takes any unique prefix.
    `env --split 'node -e "$x"'`,
    `env --split-s 'node -e "$x"'`,
    `env --un FOO node -e "$x"`,
    `env --chd /tmp node -e "$x"`,
    `flock --com 'node -e "$x"' /tmp/l`,
    `flock --comm='node -e "$x"' /tmp/l`,
    // Fails on: the sudo option skip, whose value letters (u g h p C D R T U) counted only as a whole word: `-iu root` and `-Eu root` take root as a value.
    `sudo -iu root node -e "$x"`,
    `sudo -Eu root node -e "$x"`,
    `sudo -iu root env -S 'node -e "$x"'`,
    // Fails on: the sudo value-letter groups when they matched an option with its value ATTACHED: in `sudo -uroot cmd` root is the user and the next word is the
    // command, but root ends in t (and ubuntu in u), so the skip stepped over the command word. Only the first value letter of a group takes the next word.
    `sudo -uroot sh -c 'node -e "$x"'`,
    `sudo -ugit sh -c 'node -e "$x"'`,
    `sudo -uubuntu sh -c 'node -e "$x"'`,
    `sudo -uubuntu env -S 'node -e "$x"'`,
    // The sudo rows below that carry no attached -u value were held at base and stay held (the first-value-letter rule must not release them):
    `sudo -uroot cross-env-shell 'node -e "$x"'`,
    `sudo -uroot flock /tmp/l -c 'node -e "$x"'`,
    `sudo -uhugh env -S 'node -e "$x"'`,
    `doas -uubuntu node -e "$x"`,
    `doas -uubuntu env -S 'node -e "$x"'`,
    `sudo -Hg staff node -e "$x"`,
    `sudo -nu root node -e "$x"`,
    `sudo -ED /tmp node -e "$x"`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    // Controls that stay released as the unpiped line does: a command that runs nothing of the package.
    `env -iS 'echo ok'`,
    `env --split 'echo ok'`,
    `sudo -iu root echo ok`,
    `flock --com 'echo ok' /tmp/l`,
  ])("control: %s", (line) => {
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
});

describe("a piped env reads the value of -P, -a and an option cluster ending in u, C, P or a", () => {
  // The host's env takes the next word as the value of `-iu NAME` and `-P PATH` (GNU env also of -a NAME); the unpiped line reads it that way.
  // Fails on: ENV_SINK_VALUE_OPT, which matched only the lone -u and -C, so the value word was read as the command and the line released.
  test.each([
    'env -iu FOO node -e "$x"',
    'env -P /usr/bin node -e "$x"',
    'env -iP /usr/bin node -e "$x"',
    'env -iu FOO -P /bin node -e "$x"',
    'env -a name node -e "$x"',
    'env -ia name node -e "$x"',
    `env -iu FOO env -S 'node -e "$x"'`,
    'env -vu NAME node -e "$x"',
    `env -P /bin env -S 'node -e "$x"'`,
    `env -iu FOO flock /tmp/l -c 'node -e "$x"'`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // A value letter inside a cluster takes the rest of the word (`-uP` is -u with the value P) or the next word, so the word after it is the command:
  // the host's env runs `env -uP sh -c 'echo ok-ran-sh'`, `-uu`, `-ua`, `-iuP` and `-uC` the same, and `-Pu`, `-PP` look `sh` up as the command.
  // Fails on: a class that lets a value letter sit mid-cluster, which reads sh as the value and releases the line.
  test.each(["-uP", "-ua", "-uu", "-uC", "-iuP", "-Pu", "-PP", "-au", "-aiu"])("env %s sh -c holds, piped too", (opts) => {
    const line = `env ${opts} sh -c 'node -e "$x"'`;
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // An unresolved value after -P is the directory the host's env looks the command up in (`env -P pdir echo ok` runs pdir/echo), so it is read like an
  // unresolved command word, under any launcher in front. Fails on: the -P value skip in the taint walk's prefix loop, which read `echo` as the command.
  const pvals = ['"$x"', "$x", '"${x}"', '"$HOME"', '"$(pwd)"'];
  const pre = ["", "nohup ", "sudo ", "timeout 5 ", "command ", "nice ", "exec "];
  test.each(pre.flatMap((p) => pvals.map((v) => `${p}env -P ${v} echo ok`)))("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'env -iu FOO echo "$a" | cat',
    'env -P /usr/bin echo "$a" | cat',
    'env -ia name echo "$a" | cat',
    'env -vu NAME echo "$a" | cat',
    'env -iu FOO flock /tmp/l cat "$a" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped sudo reads the value of every option that takes one, the one reader for all its spellings", () => {
  // sudo -a TYPE, -c CLASS, -r ROLE, -t TYPE, -R DIR, -T N, -U USER and the long names take the next word, or the rest of the word, as a value: `-ua root`
  // is -u with the value a, so root is the command. A value letter inside a cluster takes the rest of the word. Long names may be any unique prefix.
  // Fails on: the sudo value lists of each reader (PREFIX_VALUE_FLAG.sudo, unwrapSink's sudo loop, WRAPPER_VALUE_OPTS.sudo), which lacked a and c, the
  // long names auth-type, login-class, chroot, command-timeout and other-user, and any prefix; the value was read as the command and the line released.
  const sudoOpts = [
    "-a bsd", "-absd", "-c cls", "-ccls", "-ac", "-ua", "-ta", "-ra", "-r role", "-t type", "-T 5", "-U u", "-D /tmp", "-R /r", "-uroot -r role",
    "--auth-type bsd", "--auth-type=bsd", "--auth bsd", "--login-class cls", "--login-c cls", "--role r", "--role=r", "--ro r", "--type t", "--command-timeout 5",
    "--command 5", "--other-user u", "--chroot /r", "--us root", "--user root", "--user=root", "--chdir /tmp", "--close-from 5", "--prompt p", "--host h", "--group g",
  ];
  const sudoLines = sudoOpts.flatMap((o) => [`sudo ${o} node -e "$x"`, `sudo ${o} env -S 'node -e "$x"'`, `sh -c 'sudo ${o} node -e "$x"'`]);
  test.each(sudoLines)("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // The command is looked up under -R and -D: an unresolved value there is read like an unresolved command word, never skipped.
  // Fails on: the value skip in the taint walk's prefix loop.
  const dirVals = ['"$x"', "$x", '"${x}"', '"$(pwd)"'];
  test.each(["", "nohup ", "timeout 5 "].flatMap((p) => ["-R", "-D", "--chroot", "--chdir"].flatMap((o) => dirVals.map((v) => `${p}sudo ${o} ${v} echo ok`))))("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // The lookups and the plain value options release as the unpiped line reads them: nothing runs for -l, -V, -K, -h, and an unresolved user is no command.
  test.each([
    'sudo -a bsd -l echo "$a" | cat',
    'sudo -r role -l echo "$a" | cat',
    'sudo --role r --list echo "$a" | cat',
    'sudo --lis echo "$a" | cat',
    'sudo --vers echo "$a" | cat',
    'sudo -u "$x" echo ok | cat',
    'sudo -a bsd echo "$a" | cat',
    'sudo --role r echo "$a" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a sudo option cluster the stage loop reads with the wrong value holds piped: a false hold, filed", () => {
  // `-ac cls` is two option letters the stage loop does not read as `-a cls`: the word `cls` stays the command word, which the unnamed-command rule holds with an unresolved operand behind it. These two were released before the rule; the sudo reading (OUP-599) is its own row.
  // Fails on: bareUnknown in stageHazard.
  test.each(['sudo -ac cls -V echo "$a" | cat', 'sudo -ac cls echo "$a" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
});

describe("sudo's options are read from one table, by every reader", () => {
  // The five readers (stage reader, unwrapSink, command index, command words, dispatch) read sudo's options through sudoOpt and wrapperValueOpt, and none
  // keeps a list of its own, so one table of rows is the whole contract: kind says whether the option takes the next word, the rest of the word, or no value.
  // Fails on: any row the table reads differently (a letter or a name dropped, the first-value-letter rule, the unique-prefix rule).
  const rows: [string, "next" | "attached" | "none", string?][] = [
    ["-u", "next", "user"], ["-uroot", "attached", "user"], ["-ua", "attached", "user"], ["-a", "next", "auth-type"], ["-absd", "attached", "auth-type"],
    ["-ac", "attached", "auth-type"], ["-c", "next", "login-class"], ["-ta", "attached", "type"], ["-r", "next", "role"], ["-t", "next", "type"], ["-R", "next", "chroot"],
    ["-D", "next", "chdir"], ["-C", "next", "close-from"], ["-T", "next", "command-timeout"], ["-U", "next", "other-user"], ["-g", "next", "group"], ["-p", "next", "prompt"],
    ["-h", "next", "host"], ["-Hu", "next", "user"], ["-Eu", "next", "user"], ["-nHu", "next", "user"], ["-HuA", "attached", "user"],
    ["-l", "none"], ["-V", "none"], ["-K", "none"], ["-k", "none"], ["-i", "none"], ["-H", "none"], ["-n", "none"], ["-S", "none"], ["-ES", "none"],
    ["--user", "next", "user"], ["--user=root", "attached", "user"], ["--us", "next", "user"], ["--auth", "next", "auth-type"], ["--auth-type", "next", "auth-type"],
    ["--login-class", "next", "login-class"], ["--login-c", "next", "login-class"], ["--login", "none", "login"], ["--role", "next", "role"], ["--ro=r", "attached", "role"],
    ["--type", "next", "type"], ["--command-timeout", "next", "command-timeout"], ["--command", "next", "command-timeout"], ["--other-user", "next", "other-user"],
    ["--chroot", "next", "chroot"], ["--chdir", "next", "chdir"], ["--ch", "none"], ["--close-from", "next", "close-from"], ["--host", "next", "host"], ["--h", "none"],
    ["--help", "none", "help"], ["--he", "none", "help"], ["--list", "none", "list"], ["--lis", "none", "list"], ["--l", "none"], ["--ver", "none", "version"],
    ["--preserve-env=A", "none", "preserve-env"], ["--rem", "none", "remove-timestamp"], ["--re", "none"], ["--nonsense", "none"], ["--", "none"], ["-", "none"], ["x", "none"],
  ];
  test.each(rows.map((r) => [r.join(" "), r[0], r[1], r[2] ?? ""] as const))("%s", (_t, w, kind, name) => {
    const o = sudoOpt(w);
    expect(o.kind).toBe(kind);
    if (name) expect(o.name).toBe(name);
    expect(wrapperValueOpt("sudo", w)).toBe(kind === "next");
  });
  test("only -R, -D and their long names look the command up under their value", () => {
    expect(["-R", "-D", "--chroot", "--chdir", "--chr", "-u", "-r", "-Ru", "-uR", "--role"].map(sudoLookupDir)).toEqual([true, true, true, true, true, false, false, false, false, false]);
  });
  // Real sudo (1.9.17): `-h` alone prints the help, `-h WORD true` reads WORD as a host and errors (nothing runs); -K, -V and -v with words after print usage, -k runs
  // the command. So -h with a following word is a value option here, and none of -h, -K, -V releases a command that would run: they only look it up.
  test.each(['sudo -h host echo "$a" | cat', 'sudo -K echo "$a" | cat', 'sudo -V echo "$a" | cat'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  test('sudo -k runs its command: `sudo -k node -e "$x" | cat` holds as the unpiped line does', () => {
    expect(held('sudo -k node -e "$x"').length).toBeGreaterThan(0);
    expect(held('sudo -k node -e "$x" | cat')).toEqual(held('sudo -k node -e "$x"'));
  });
});

describe("OUP-578: env --unset, the directory env -P looks the command up in, sudo's one table in the shell reader, attached sudo directory values", () => {
  // BSD env reads --unset and --un as no-value options (`env --unset sh -c ...` runs sh), GNU env takes NAME after --unset: the word after it is skipped only when
  // it is not a shell, an interpreter or a wrapper word, so the line holds under both readings.
  // Fails on: the long unset value skip in the stage reader's prefix loop, which skipped sh and released the line.
  test.each([
    `env --unset sh -c 'node -e "$x"'`,
    `env --un sh -c 'node -e "$x"'`,
    `nohup env --unset sh -c 'node -e "$x"'`,
    `env --unset FOO node -e "$x"`,
    `env --unset=FOO sh -c 'node -e "$x"'`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([`env --unset FOO echo "$a" | cat`, `env --un FOO echo "$a" | cat`])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // env -P DIR runs the command found in DIR (`env -P d cat README.md` runs d/cat; the value may also be attached: -Pd, -iPd): a value that is relative, attached
  // or unresolved is a directory of the package or of the shell, so the command is read like an unresolved word, piped and unpiped alike.
  // Fails on: the -P value handling of the unpiped command index and of the taint walk, which read cat as the command.
  const pLines = ['env -P"$x" cat README.md', 'env -iP"$x" cat README.md', "env -Pd cat README.md", "env -iPd cat README.md", "env -P d cat README.md", "env -P bin cat README.md", "env -P ./bin cat README.md", "env -P node_modules/.bin cat README.md", "env -P . cat README.md", 'env -P "$x" cat README.md'];
  test.each(pLines.flatMap((l) => [l, `nohup ${l}`, `sudo ${l}`]))("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each(["env -P /usr/bin cat README.md", "env -iP /usr/bin cat README.md", "env -P/usr/bin cat README.md"])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
    expect(held(`${line} | cat`)).toEqual([]);
  });
  // The shell reader (shell-classes.ts) read sudo's options from a list of its own: `sudo -Hu root sh -c "$x"` skipped no value, read root as the command.
  // Fails on: WRAP.sudo in shell-classes.ts.
  test.each(["-Hu root", "-Eu root", "-nHu root", "--us root", "--prompt p", "--chroot /r", "--close-from 5", "--command-timeout 5", "--gro g", "-a bsd", "-c cls", "--role r"].map((o) => `sudo ${o} sh -c "$x"`))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // An attached sudo directory value is as unresolved as a separate one: `sudo -R"$x" echo ok` looks echo up under $x.
  // Fails on: sudoLookupDir, which read only the next word.
  test.each(['sudo -R"$x" echo ok', 'sudo --chroot="$x" echo ok', "sudo --chdir=$x echo ok", 'sudo -D"$(pwd)" echo ok'])("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // OUP-585: sudo -R DIR looks the command up under DIR, so an attached expansion or a DIR that is no absolute literal path holds, unpiped and piped alike; -D DIR runs the command in DIR, which does
  // not move its lookup, so only an expansion in it holds. Fails on: the sudo -R / -D value in the shell reader (shell-classes.ts), which read the next word of -R and -D and not an attached value, and the
  // relative literal -R DIR in both readers.
  // OUP-585 slice 2: BSD env reads a word of option letters as a cluster in which a second dash (`--iP`) is the same no-value flag as i, and the first value letter (u C P S) takes the rest of the word or
  // the next one. Run on this host's env: `env --P d cat`, `--iP d cat`, `--Pd cat`, `-ivu x -P d cat` and `-iP /usr/bin -P d cat` run d/cat; `-iu d sh -c ...` runs sh with d the unset name; `--S"x"` splits x.
  // Fails on: the P, S and u cluster reads of the env branch in shell-classes.ts (value letters were read only alone), and bsdUnsetStages, which kept the value of `-u` and `--u` only.
  test.each([
    'sudo -D"$x" cat README.md', 'sudo -R"$x" cat README.md', 'sudo --chroot="$x" cat README.md', "sudo --chdir=$x cat README.md", 'sudo -D $x cat README.md', 'sudo -nD"$x" cat README.md',
    "sudo -R d cat README.md", "sudo -Rd cat README.md", "sudo --chroot=d cat README.md", "sudo --chroot d cat README.md", "sudo -R ./bin cat README.md", "sudo -nR d cat README.md", "sudo -u root -R d cat README.md", 'sudo -R "d" cat README.md', "sudo -R bin cat README.md",
    "env --P d cat README.md", "env --iP d cat README.md", "env --Pd cat README.md", "env -ivu x -P bin cat README.md", "env -iP /usr/bin -P d cat README.md", "env -ivP /usr/bin -iP ./bin cat README.md", "env -P /usr/bin -P d cat README.md",
    'env -iu d sh -c "$x"', 'env -ivu d sh -c "$x"', 'env --S"$x" cat README.md', 'env -iS "$x"', 'env --iS "$x"', 'env -vS"$x"', `env -iS 'node -e "$x"'`, `env --iS 'node -e "$x"'`, `env -vS'node -e "$x"'`, 'env --un -iu --un "$x" cat README.md', 'env --un -ivu --un "$x" cat README.md',
  ])("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    "sudo -R /abs cat README.md", "sudo -R/abs cat README.md", "sudo --chroot=/abs cat README.md", "sudo -D d cat README.md", "sudo -D/x cat README.md", "sudo --chdir=d cat README.md", "sudo -nD d cat README.md", 'cat -n"$x" README.md', 'sudo -u root cat README.md',
    "env -iP /usr/bin cat README.md", "env --P /usr/bin cat README.md", "env --iP /usr/bin cat README.md", "env -ivu x -P /usr/bin cat README.md", "env -iu d cat README.md", "env -ivu d cat README.md", "env --P/x cat README.md", "env -iP/x cat README.md",
  ])("control: %s stays released, piped too", (line) => {
    expect(held(line)).toEqual([]);
    expect(held(`${line} | cat`)).toEqual([]);
  });
  // OUP-585 slice 3: sudo -s / --shell and -i / --login run a shell, so the words after the options are shell text and a shell with none reads its standard input; BSD env runs the word after --un and --unset
  // (`env --unset sh` is sh). Fails on: the sudoShell read and the BSD reading of `env --unset WORD` in stageHazard (install-closure.ts): the stage's command was taken as sudo's own, or as consumed by the option.
  test.each([
    'echo "$x" | sudo -s', 'echo "$x" | sudo -i', 'echo "$x" | sudo --shell', 'echo "$x" | sudo --login', 'echo "$x" | sudo -sH', 'echo "$x" | sudo -u root -s', 'echo "$x" | sudo --sh',
    'echo "$x" | env --unset sh', 'echo "$x" | env --un sh', 'echo "$x" | env --unse bash', 'echo "$x" | sudo env --unset sh',
    'sudo -s cat "$x" | cat', 'sudo -i cat "$x" | cat', 'sudo --shell cat "$x" | cat', 'sudo --login cat "$x" | cat', 'sudo -sH cat "$x" | cat', 'sudo -u root -s cat "$x" | cat',
  ])("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([
    "echo a | sudo -s", "sudo -s cat README.md | cat", "sudo -i cat README.md | cat", 'echo "$x" | sudo cat README.md', 'echo "$x" | env --unset FOO cat README.md', 'echo "$x" | sudo -u s cat README.md', 'echo "$x" | sudo -us cat README.md',
    "sudo -us cat README.md | cat", 'echo "$x" | sudo -u root cat README.md', 'sudo -us cat "$y" | cat', 'echo "$x" | sudo --s cat README.md', 'echo "$x" | sudo --li', 'echo "$x" | sudo --l', 'echo "$x" | sudo -u i',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // OUP-598: BSD env (getopt string -0C:iP:S:u:v on this host) takes no value for --un and --unset and runs the next word, so `env --un /bin/sh` is /bin/sh reading its standard input, as `env --un sh` is; its -C
  // (also in a cluster, and with a second dash: --C, --iC, -0C) takes the next word as the directory, whatever it looks like. Each row is released on the base and held after (real env, a fake sh by absolute path:
  // it runs on every row). Fails on: the path word of stageHazard (install-closure.ts) being read as a package file when it is an absolute path to a system runner.
  test.each([
    'echo "$x" | env --un /bin/sh', 'echo "$x" | env --unset /bin/sh', 'echo "$x" | env --unset /usr/bin/bash', 'echo "$x" | env --uns /bin/dash', 'echo "$x" | env --un /usr/local/bin/node',
    'echo "$x" | env --un --C --unset /bin/sh', 'echo "$x" | env --un --iC --unset /bin/sh', 'echo "$x" | env --un -0C --unset /bin/sh', 'echo "$x" | env --un -P --unset /bin/sh',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // An absolute path whose basename is a runner name takes the runner's reading, which looks at the script word and the code flag: a substitution in a later operand held as a path word and must still hold.
  // Fails on: dropping the `systemRunner && rest.some(taints)` hold after the path word in stageHazard.
  test.each([
    '/abs/pkg/sh script.sh "$(cmd)" | cat', '/abs/pkg/node a.js "$(cmd)" | cat', 'echo a | /abs/pkg/bash a.sh "$(cmd)"', 'echo a | env --un /abs/pkg/sh a.sh "$(cmd)"',
  ])("%s holds, as the path word did", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    'echo "$x" | env --un /bin/cat', 'echo "$x" | env --un /bin/sh README.md', 'echo "$x" | env -u d /bin/cat README.md', 'echo "$x" | env --un -0C /tmp /bin/cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // The value options C and the cluster with several prefix letters before the value letter: a lone -C and `-ivC` take the next word.
  // Fails on: dropping C from the value class, or the star of the prefix letters, in ENV_STAGE_VALUE_OPT.
  test.each([`sudo -u root env -C '$x' sh -c 'node -e "$y"'`, `env -ivC $x $y`, `env -C /tmp env -S 'node -e "$x"'`, `env -ivC /tmp env -S 'node -e "$x"'`])("%s", (line) => {
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // env --unset WORD, WORD a shell, an interpreter or a wrapper: BSD env runs WORD and GNU env unsets it and runs what follows. Each reading runs a command with the
  // expansion, so the line holds piped and unpiped alike. `--u` takes its value on BSD too (one reading). A plain NAME or a harmless command is released.
  // Fails on: the second (GNU) reading shellStages adds for the stage; the SINK_WORD or WRAP_BINS half of envUnsetNamesCommand; the `--un` minimum.
  test.each([
    'env --u sh node -e "$x"',
    'env --un sh node -e "$x"',
    'env --unset sh node -e "$x"',
    `env --unset node sh -c 'node -e "$x"'`,
    'env --unset nohup node -e "$x"',
    'env --unset \\sh node -e "$x"',
    'nohup sudo -B env --un sh -C/tmp -u. node -e "$x"',
  ])("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  // Only the BSD reading holds these: GNU env unsets the word and runs what follows, which is harmless alone (`echo "$x"`, `5 node -e ...` names no command) but is run by the
  // wrapper or interpreter word when BSD env runs it. Fails on: dropping the WRAP_BINS half (timeout, nice), the SINK_WORD half (node).
  test.each(['env --unset timeout 5 node -e "$x"', 'env --unset nice -n 5 node -e "$x"', 'env --unset node echo "$x"'])("%s holds, piped too", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  // `--u` takes its value on BSD env too (a single reading), so the word after it is only a name: no command runs. Fails on: the --un minimum of envUnsetNamesCommand.
  test.each(['env --u node echo "$x"'])("%s is released, piped", (line) => {
    expect(held(`${line} | cat`)).toEqual([]);
  });
  test.each(["env --unset FOO cat README.md", "env --unset sh cat README.md"])("%s is released, piped too", (line) => {
    expect(held(line)).toEqual([]);
    expect(held(`${line} | cat`)).toEqual([]);
  });
  // sudo's -c and -a take a value, so `-cl` is -c with the value l (not the list option): the command after it runs.
  // Fails on: the sudo value letters of WRAPPER_LOOKUP (the old list had no a and no c).
  test.each(['sudo -cl node -e "$x"', 'sudo -al node -e "$x"'])("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
});

describe("OUP-578: env --unset in the shell reader, any prefix, read as GNU env and as BSD env", () => {
  // The shell reader read the exact word --unset only, and only as GNU env does. GNU takes NAME for --u, --un, --uns, --unse and --unset; BSD takes none for all but --u.
  // Fails on: the ENV_UNSET prefix pattern (--un ... --unse), the bsdUnsetStages reading (--unset timeout 5 ...), the --un minimum of ENV_UNSET_BSD_NONE (--u takes its value on both).
  test.each([
    'env --un sh sh -c "$x"',
    'env --un FOO sh -c "$x"',
    'env --unset timeout 5 sh -c "$x"',
    'env --unse /bin/sh sh -c "$x"',
    'env --uns sh sh -c "$x"',
    'env --un \\sh sh -c "$x"',
    'env --un python3 sh -c "$x"',
    'env --u sh sh -c "$x"',
    'env --unset sh sh -c "$x"',
    'env --un node -e "$x"',
  ])("%s holds, piped too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each(["env --un FOO cat README.md", "env --un sh cat README.md"])("%s is released, piped too", (line) => {
    expect(held(line)).toEqual([]);
    expect(held(`${line} | cat`)).toEqual([]);
  });
  // `--u` takes its value on BSD env too, so the word after it is a name and not the command (the unpiped reader holds more, which is not read here).
  // Fails on: the --un minimum of ENV_UNSET_BSD_NONE.
  test.each(['env --u timeout 5 sh -c "$x"', 'env --u sh echo "$x"'])("%s is released, piped", (line) => {
    expect(held(`${line} | cat`)).toEqual([]);
  });
  // BSD reads `--un` as `-i -u n`, so what follows is an ordinary option run (`-u FOO sh -c ...` runs sh), and the GNU reading takes `-u` as the name and runs FOO; an expansion after the
  // option is a command word BSD runs. Every --un-or-longer option gets both stages, whatever the next word is. Fails on: the BSD stage being added only for some next words.
  test.each([
    'env --un -u FOO sh -c "$x"',
    'env --uns -u FOO bash -c "$x"',
    'env --unse -u FOO timeout 5 sh -c "$x"',
    'env --un -u FOO -u BAR sh -c "$x"',
    '/usr/bin/env --un -u PATH sh -c "$x"',
    'env --unset -u FOO sh -c "$x"',
    'env --un "$x" cat README.md',
    'env --uns "$x" cat README.md',
    'env --unse "$x" cat README.md',
    'env --unset "$x" cat README.md',
    "env --un $x",
    "env --un sh$x -c 1",
    "env -i --un \"$x\" cat README.md",
    'sudo env --un "$x" cat README.md',
    'echo a | env --un -u FOO sh -c "$x"',
  ])("%s holds, piped too", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  // A second --un-or-longer behind an option that takes a value is dropped too: left in, the GNU reading lets it take the next word (`"$x"` or `timeout`) as its NAME.
  // Fails on: dropping the first such word only.
  const longLine = `env ${"-u A --un ".repeat(1000)}sh -c "$x"`;
  test.each([
    'env --unse -i --un "$x" cat README.md',
    'env --unset -i --un timeout 5 sh -c "$x"',
    'env --un -u A --un timeout 5 sh -c "$x"',
    'env --un -u A --un "$x" cat README.md',
    'sudo env --unset -i --un "$x" cat README.md',
    'echo a | env --un -u A --un "$x" cat README.md',
    'env --un -u A --un "$x"',
    'env --un -i --un "$x" cat README.md',
    'env --un - --unse "$x" cat README.md',
    'env "--un" - --unse "$x" cat README.md',
    "env '--un' -u A '--un' \"$x\" cat README.md",
    longLine,
  ])("%s holds, piped", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  // An option of BSD env that takes a value keeps the word after it, even when that word is a --un-or-longer spelling: `-u --un` unsets a name called --un, and the word after it is the
  // command. Fails on: dropping every --un* word, and on the value flag of the walk (-u, --u).
  test.each([
    'env --un -u --unset timeout 5 sh -c "$x"',
    'env --un -u --un "$x" cat README.md',
    'sudo env --un -u --un "$x" cat README.md',
    'echo a | env --un -u --un "$x" cat README.md',
    'env --u --un --un timeout 5 sh -c "$x"',
    'env --u --unset --un "$x" cat README.md',
    'env --un --u --uns timeout 5 sh -c "$x"',
    'env -i -u --un --un "$x" cat README.md',
  ])("%s holds, piped", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
});

describe("OUP-583 D: a script path behind timeout, nice and the other wrappers the sink reader did not step", () => {
  // unwrapSink stepped command, builtin, exec, nohup, time, env and cross-env, sudo, doas and xargs; behind timeout, nice, stdbuf, ionice, setsid, chrt, caffeinate and arch
  // it only looked for a later shell or interpreter word, so `timeout 5 ./sub/x.js "$x"` was not read as a script path with an expansion argument and the piped line released.
  // Fails on: unwrapSink's wrapper step (the closing block "A wrapper this does not name").
  const wr = ["timeout 5", "timeout -s KILL 5", "timeout -sKILL 5", "timeout --signal=KILL 5", "timeout -k 2 5", "timeout -k2 5", "timeout --kill-after=2 5", "timeout --foreground 5", "timeout -v 5s", "nice", "nice -n 5", "nice -n5", "nice -5", "nice --adjustment=5", "stdbuf -o0", "stdbuf -oL -e0", "stdbuf -i 0", "ionice -c 3", "ionice -c3", "ionice -n 4", "ionice -c 2 -n 7", "setsid", "setsid -w", "setsid --fork", "chrt 1", "chrt -f 1", "chrt --fifo 1", "caffeinate", "caffeinate -i", "caffeinate -t 5", "arch", "timeout 5 nice -n 5", "nice timeout 5", "sudo -u root timeout 5", "timeout 5 env"];
  const quoted = (body: string) => [`sh -c '${body}'`, `sh -c "${body.replace(/"/g, '\\"').replace(/\$/g, "\\$")}"`, `sh -c $'${body}'`];
  test.each(wr.flatMap((w) => [`sh -c '${w} ./sub/x.js "$x"'`, `${w} ./sub/x.js "$x"`]))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each(["timeout 5", "nice -n 5", "stdbuf -o0"].flatMap((w) => quoted(`${w} ./sub/x.js "$x"`)))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // Nested bodies and a heredoc body.
  test.each([
    `sh -c 'sh -c '\\''timeout 5 ./sub/x.js "$x"'\\'''`,
    `sh -c 'sh -c '\\''sh -c '\\\\'\\''nice ./sub/x.js "$x"'\\\\'\\'''\\'''`,
    `sh <<'X'\ntimeout 5 ./sub/x.js "$x"\nX`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // An option the table does not know stops the step, and the line is read as before (the sink-word search): nothing that could be the command is skipped.
  // An unresolved operand is no silent value: `timeout "$x" ./sub/x.js` and `nice -n "$x" ./sub/x.js` are read like an unresolved command word.
  // The unresolved value is no command: the piped line holds at least the file the command names (the unpiped line holds every file, as it does for any unresolved word).
  test.each(['timeout "$x" ./sub/x.js', 'nice -n "$x" ./sub/x.js', 'chrt "$x" ./sub/x.js', `sh -c 'timeout "$x" ./sub/x.js'`, `sh -c 'nice -n "$x" ./sub/x.js'`])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toContain("file sub/x.js");
  });
  // A step past an unknown option would take the word after it as timeout's duration or the value of the option: `timeout --bogus sh -c ...` would then run no shell.
  // Fails on: a step that skips an option the table does not know.
  test.each([`timeout --bogus sh -c 'node -e "$x"'`, `nice --bogus sh -c 'node -e "$x"'`, `stdbuf -q sh -c 'node -e "$x"'`, `chrt --bogus sh -c 'node -e "$x"'`].flatMap((l) => [l, `sh -c '${l.replace(/'/g, "'\\''")}'`]))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // chrt, ionice and setsid are read by the taint walk from the same table (no second list): the nested lines hold.
  test.each([`sh -c 'chrt "$x" ./sub/x.js'`, `sh -c 'chrt 1 "$x" ./sub/x.js'`, `sh -c 'ionice -c "$x" ./sub/x.js'`, `sh -c 'setsid "$x" ./sub/x.js'`, `sh -c 'ionice -c 3 "$x" ./sub/x.js'`])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toContain("file sub/x.js");
  });
  test.each(["timeout --nosuch 5 ./sub/x.js", "nice -z ./sub/x.js", "stdbuf -q ./sub/x.js"].flatMap((l) => [l, `sh -c '${l}'`]))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // Controls: the same wrappers around a plain command with an expansion stay released, as the unpiped line reads them.
  test.each(wr.flatMap((w) => [`sh -c '${w} echo "$a"' | cat`, `${w} echo "$a" | cat`]))("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // Work, not time: a line of nested sh -c bodies, three wrappers in each, steps wrappers a bounded number of times more than the body one level up (the run: 1.5x to 2.3x per level
  // for depth 1 to 4, 3x is the bound), and a hostile line costs at most twice its harmless pair for every wrapper.
  test("nested bodies step wrappers a bounded number of times per level", () => {
    const steps = (hook: string): number => {
      const before = wrapStepCount();
      held(`${hook} | cat`);
      return wrapStepCount() - before;
    };
    const nest = (b: string): string => `sh -c '${b.replace(/'/g, "'\\''")}'`;
    let body = `timeout 5 nice -n 5 stdbuf -o0 ./sub/x.js "$x"`;
    const counts: number[] = [];
    for (let d = 1; d <= 4; d++) {
      body = nest(body);
      counts.push(steps(body));
    }
    for (let d = 1; d < counts.length; d++) expect(counts[d]!).toBeLessThanOrEqual(3 * counts[d - 1]!);
    expect(counts[0]!).toBeGreaterThan(0);
  });
  test.each(["timeout 5", "nice -n 5", "stdbuf -o0", "ionice -c 3", "setsid", "chrt 1", "caffeinate", "arch"])("%s: the hostile line steps at most twice what the harmless one does", (w) => {
    const steps = (hook: string): number => {
      const before = wrapStepCount();
      held(`${hook} | cat`);
      return wrapStepCount() - before;
    };
    const harmless = steps(`${w} echo "$a"`);
    expect(harmless).toBeGreaterThan(0);
    expect(steps(`${w} ./sub/x.js "$x"`)).toBeLessThanOrEqual(2 * harmless); // the run: exactly 2x (the line is read twice)
  });
});

describe("OUP-583 D: the wrapper table reads the spellings the real tools take", () => {
  // util-linux chrt takes no priority with -o, -b, -i or -d: the word after is the command. timeout -fs KILL 5 takes KILL as the signal, so $x is the command.
  // Fails on: the digits step of chrt's operand, the cluster step of timeout's short options (sf and sv).
  test.each([
    'echo "$x" | chrt -o bash -s',
    'echo "$x" | chrt --other bash -s',
    'echo "$x" | chrt -b bash -s',
    "timeout -fs KILL 5 $x | cat",
    "sh -c 'timeout -fs KILL 5 $x' | cat",
    "timeout -vk2 5 $x | cat",
    "timeout --sig KILL 5 $x | cat",
    'chrt 1 sh -c "$x" | cat',
    'chrt -f 1 eval "$x" | cat',
    'chrt -o node -e "$x" | cat',
    'chrt -o sh -c "$x" | cat',
    'ionice -t sh -c "$x" | cat',
  ])("%s holds, piped", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // An unresolved value or operand of a table wrapper is no word to skip: the line holds. Fails on: the open-value, open-operand and open-option checks of wrapStep, and the nothing-after check.
  test.each(["timeout -s $s 5 true | cat", "timeout $d true | cat", "timeout -s$s 5 true | cat", "arch -arch $a true | cat", "chrt -Z true | cat"])("%s holds, piped", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // `--` ends the options of the wrapper: timeout -- 5 $x runs $x after the duration. Fails on: the `--` step of wrapStep.
  test.each([
    "timeout -- 5 $x | cat",
    "timeout -f -- 5 $x | cat",
    "timeout -s KILL -- 5 $x | cat",
    "timeout --fore -- 5 $x | cat",
    "echo a | timeout -- 5 $x",
    "y=$(timeout -- 5 $x) | cat",
    "sh -c 'nice -- ./sub/x.js \"$x\"' | cat",
  ])("%s holds, piped", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // The shell reader and the stage reader read a wrapper's options with the same table (clusters, a unique long prefix, arch's value options): the body or the code after them is read.
  // Fails on: the table step of the shell reader (src/shell-classes.ts) and of stageCommand.
  test.each([
    'timeout -fs KILL 5 sh -c "$x" | cat',
    'timeout --sig KILL 5 sh -c "$x" | cat',
    'timeout --k 2 5 sh -c "$x" | cat',
    'caffeinate -it 5 sh -c "$x" | cat',
    'arch -d X -arm64 sh -c "$x" | cat',
    'timeout -fs KILL 5 node -e "$x" | cat',
    'timeout --sig KILL 5 node -e "$x" | cat',
    'nice --adj 5 sh -c "$x" | cat',
    'stdbuf --out L sh -c "$x" | cat',
    'chrt 1 sh -c "$x" | cat',
    'chrt -o sh -c "$x" | cat',
    'ionice -t sh -c "$x" | cat',
  ])("%s holds, piped", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
});

describe("OUP-597: an unnamed command word with an unresolved variable operand holds in a pipeline, as it holds with no pipe", () => {
  // A command word that is no plain filter, plain command, system runner or named tool, with a variable operand the line cannot resolve, may run the file its variable names (a throwaway interpreter `foo` that sources its first argument ran the file piped on this host). Only the command word of the stage, behind the launchers the stage loop already walks (command, builtin, exec, time, nice, nohup, env, timeout, sudo).
  // This rule walked no launcher of flock, cross-env, dotenv and env-cmd: the next block does (OUP-602). A path launcher is walked as before.
  // Fails on: bareUnknown in stageHazard (install-closure.ts), the unknown-command branch and the path-word branch.
  test.each([
    'foo "$x" | cat', './run "$x" | cat', '/abs/foo "$x" | cat', 'foo $x | cat', 'foo ${x} | cat', 'foo "$x" bar | cat', 'foo bar "$x" | cat', 'touch "$x" | cat', '\\foo "$x" | cat', '"foo" "$x" | cat', '(foo "$x" | cat)',
    'foo node "$x" | cat', 'foo bash "$x" | cat', './run node "$x" | cat',
    'command foo "$x" | cat', 'builtin foo "$x" | cat', 'exec ./run "$x" | cat', 'time foo "$x" | cat', 'nice foo "$x" | cat', 'nohup foo "$x" | cat', 'env A=1 foo "$x" | cat', 'timeout 5 foo "$x" | cat', 'sudo foo "$x" | cat',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(line.replace(/ \| cat$/, ""))).not.toEqual([]);
  });
  test.each([
    'cat "$x" | cat', '/bin/cat "$x" | cat', '/bin/rm "$x" | cat', 'ls "$x" | cat', 'echo "$x" | cat', 'rm "$x" | cat', 'npm view "$x" | cat', 'echo a | cat', 'xargs echo "$a" | cat',
    'node-gyp rebuild --target="$V" | cat', 'prebuild-install "$x" | cat', 'x=$(foo "$f")', 'echo $(foo "$f")', 'DIR=$(dirname "$(readlink -f "$0")")', 'x=$(uname -m)', 'x=$(cat "$f")', 'x=$(npm bin)',
    'xargs env A=1 cat "$x" | cat', 'xargs nohup cat "$x" | cat', 'flock /tmp/l cat "$a" | cat', 'cross-env NODE_ENV=x echo "$a" | cat', 'dotenv -e .env -- echo "$a" | cat', 'nohup flock /tmp/l cat "$a" | cat', 'env -iu FOO flock /tmp/l cat "$a" | cat',
    'env --u timeout 5 sh -c "$x" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // The path launchers the stage loop walks (`echo "$x" | /usr/local/bin/sudo -s`) are walked as before: this rule changes nothing there.
  test.each(['echo "$x" | /usr/local/bin/sudo -s', 'echo "$x" | ./sudo -s', 'echo "$x" | /opt/homebrew/bin/env --unset bash'])("%s holds as on the parent", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
});

describe("OUP-602: a subshell or brace group around an unnamed command, and an unnamed command behind flock, dotenv or env-cmd, hold as the bare command holds", () => {
  // The rule above applied to a stage that is a pipe stage only. A stage inside `( ... )` or `{ ...; }` is read the same, a brace group that feeds a pipe feeds it all its stages
  // (the group was read as the closing `}` alone), and flock, dotenv, dotenv-cli, env-cmd and cross-env as the command word are walked to the command they run.
  // Real forms probed on the parent: each line below released while the bare `foo "$x"` held.
  // Fails on: stageHazard (install-closure.ts), bareUnknown and the path-launcher test not counting a grouped stage; shellStagesAt not opening a group at `{`; the stage loop not walking LAUNCHER_STAGE.
  test.each([
    '(foo "$x")', '( foo "$x" )', '(foo "$x"; true)', '(foo "$x" bar)', '(./foo "$x")', '(/abs/foo "$x")', '(sudo foo "$x")', '(nohup foo "$x")', 'true && (foo "$x")',
    // a launcher named by a path outside the system's bin directories is a file of the package: its operand holds in a group as in a pipe
    '(/opt/homebrew/bin/nohup foo "$x")', '(./sudo foo "$x")', '(/usr/local/bin/env foo "$x")', '(./nohup foo "$x")', '(./nohup cat "$x")', '(./env cat "$x")',
    '{ foo "$x"; } | cat', '{ foo "$x"; true; } | cat', 'true; { foo "$x"; } | cat', '{ foo "$x"; } 2>&1 | cat', '{ foo "$x"; } > o', '{ ./run "$x"; } | cat',
    // a brace group after a keyword, a nested one, and one inside a subshell: the closing `}` closes only a brace group
    '( if true; then { true; }; fi; foo "$x" )', '{ { true; }; foo "$x"; } | cat', '{ { true; }; foo "$x"; } > o', 'if true; then { foo "$x"; } | cat; fi', '! { foo "$x"; } | cat',
    'flock f foo "$x" | cat', 'flock -w 5 f foo "$x" | cat', 'flock f ./run "$x" | cat', 'nohup flock f foo "$x" | cat', 'dotenv foo "$x" | cat', 'dotenv -e .env -- foo "$x" | cat',
    'dotenv-cli -e .env foo "$x" | cat', 'env-cmd foo "$x" | cat', 'env-cmd -f .env -- foo "$x" | cat', 'cross-env A=1 foo "$x" | cat', '(flock f foo "$x")',
    // a launcher is walked one layer: the wrapper it launches is read by the stage loop (its value flags, sudo -s, a path word), as it is bare
    'flock f timeout "$t" cat a | cat', 'flock f sudo -s cat "$x" | cat', 'flock f nice -n "$n" cat a | cat', 'flock f npx cat "$x" | cat', 'flock f doas cat "$x" | cat',
    // a path-qualified launcher is a file of the package, as a path-qualified nohup is
    './flock f cat "$x" | cat', '(./flock f cat "$x")', './env-cmd cat "$x" | cat', 'node_modules/.bin/cross-env A=1 cat "$x" | cat',
    // a quoted or escaped `}` closes nothing
    '{ true; "}"; foo "$x"; } > o', '{ case a in a) true;; esac; foo "$x" > o; }', '{ true; \\}; foo "$x"; } > o',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    '(cat "$x")', '(echo "$x")', '(ls "$x")', '(mkdir -p "$d")', '(npm view "$x")', '(echo a)', '(true)', 'true && (cat "$x")',
    '{ cat "$x"; } | cat', '{ echo "$x"; } | cat', '{ ls "$x"; true; } | cat', '{ echo a; } | cat',
    // after the group has closed, a later stage is not in it (the redirect form is the one shape where a grouped and an ungrouped stage differ)
    '{ true; }; foo "$x" > o', '{ { true; }; }; foo "$x" > o', '{ true; } | cat; foo "$x" > o', 'if true; then { true; } fi; foo "$x" > o', 'for i in a; do { true; } done; foo "$x" > o', 'if { true; } then true; fi; foo "$x" > o', 'while { false; } do true; done; foo "$x" > o',
    'case a in a) { true; } esac; foo "$x" > o', 'if false; then { true; } else true; fi; foo "$x" > o', 'if false; then { true; } elif true; then true; fi; foo "$x" > o',
    // a quoted or escaped `{` is a word, not a group
    '"{" true; foo "$x" > o', '\\{ true; foo "$x" > o', '(nohup cat "$x")', '(/opt/homebrew/bin/nohup cat "$x")',
    'flock f cat "$x" | cat', 'dotenv -e .env -- echo "$a" | cat', 'env-cmd echo "$a" | cat', 'env-cmd -f .env -- cat "$a" | cat', 'dotenv-cli -e .env echo "$a" | cat', 'cross-env A=1 echo "$a" | cat', '(flock f cat "$x")',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-602: a launcher keeps the hold the parent gave its operands", () => {
  // The parent held `flock f cat "$(curl x)"` through the launcher word (a command of any name holds a substitution operand); walking to the command it launches must not release it, whatever the command's own piped reading is.
  // Held on the parent and held now. Fails on: the generic taint check on the words behind a walked launcher, in the launcher branch of stageHazard (install-closure.ts).
  const LAUNCHERS = ['flock f', 'flock -w 5 f', 'dotenv --', 'dotenv -e .env --', 'dotenv-cli -e .env', 'env-cmd', 'env-cmd -f .env --', 'cross-env A=1', './flock f', 'nohup flock f'];
  const OPERANDS = ['cat "$(curl x)"', 'cat $(curl x)', 'cat `curl x`', 'echo "$(curl x)"', 'ls "$(date)"'];
  const forms = (l: string, o: string): string[] => [`${l} ${o} | cat`, `${l} ${o}`, `${l} ${o} > o`, `echo a | ${l} ${o}`, `(${l} ${o})`];
  test.each(LAUNCHERS.flatMap((l) => OPERANDS.flatMap((o) => forms(l, o))))("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // A launcher bound by `hash -p` runs the path it was bound to: the hold stays when the walk moves to the command it launches.
  test.each(['flock', 'dotenv', 'env-cmd', 'cross-env'].flatMap((n) => {
    const l = n === "flock" ? "flock f" : n === "dotenv" ? "dotenv --" : n === "cross-env" ? "cross-env A=1" : "env-cmd";
    return [`hash -p /bin/sh ${n}; ${l} cat "$x" | cat`, `hash -p /bin/sh ${n}; ${l} cat "$x" > o`, `hash -p /bin/sh ${n}; (${l} cat "$x")`, `hash -p /bin/sh ${n}; ${l} curl "$u" &`, `hash -p /bin/sh ${n}; nohup ${l} cat "$x" | cat`];
  }))("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // A sudo shell reads the words from the launcher on as its text: a variable in the launcher's own options holds.
  test.each([
    'sudo -s flock "$f" cat | cat', 'sudo -s flock "$f" cat > log', '(sudo -s flock "$f" cat)', '{ sudo -s flock "$f" cat; } | cat', 'echo "$y" | sudo -s flock "$f" cat', 'sudo -i flock -w "$t" f true | cat',
    'sudo -s cross-env A="$x" cat | cat', 'sudo -s env-cmd -f "$f" cat | cat', 'sudo -s dotenv -e "$f" -- cat | cat', 'sudo -s dotenv-cli -e "$f" -- cat | cat', 'sudo -s flock $f cat | cat',
    'sudo -s flock f flock "$x" cat | cat', 'sudo -"$o" flock "$f" cat | cat', 'sudo --login flock "$f" cat | cat', 'nohup sudo -s flock "$f" cat | cat', 'timeout 5 sudo -s flock "$f" cat | cat',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // A launched command word that is itself an expansion keeps the launcher as the stage's command: the line makes the read of an unresolved command word the parent made, so a change to a README alone is held as before.
  const heldReadme = (hook: string): number => {
    const pj = JSON.stringify({ name: "x", version: "1", scripts: { postinstall: hook } });
    return prepass("npm", map({ "package.json": pj, "README.md": "a" }), map({ "package.json": pj, "README.md": "b" })).hard.length;
  };
  test.each(['flock f ./$x; node -e "$y" | cat', 'flock -w 5 f ./$x && node -e "$y" | tee o', 'dotenv -- ./$x; cross-env A=1 node -e "$y" | cat', 'env-cmd ./$x; sh -c \'node -e "$y"\' | cat', 'cross-env A=1 ./"$x"; node -e "$y" | cat'])("%s holds a changed README", (line) => {
    expect(heldReadme(line)).toBeGreaterThan(0);
  });
  // A stage behind a walked launcher holds wide (the launcher as the command made no hit, and a hit would skip the caller's wide fallback): a launched wrapper, `sh -c` or `eval` with an expansion command word.
  test.each(['flock f nohup ./$x; node -e "$y" | cat', 'flock f env ./$x; node -e "$y" | cat', 'flock f timeout 5 ./$x; node -e "$y" | cat', 'dotenv -- sudo ./$x; node -e "$y" | cat', "flock f eval './$x'; node -e \"$y\" | cat", "flock f sh -c './$x'; node -e \"$y\" | cat",
    "cross-env A=\"$x\" sh -c './$x' > o", "flock $f sh -c './$x' &"])("%s holds a changed README", (line) => {
    expect(heldReadme(line)).toBeGreaterThan(0);
  });
  // A brace group opened behind a pipe inside a subshell reads what feeds the subshell as well as what feeds the group.
  test.each(['cat "$x" | ( echo a | { true; sudo -s; } )', 'cat "$x" | ( echo a | { true; sudo -i; } )', 'cat "$x" | ( echo a | { true; sh; } )', 'cat "$x" | ( echo a | { true; bash -s --; } ) > o', 'cat "$x" | ( echo a | { { true; }; node; } )'])("%s holds", (line) => {
    expect(held(line).length + heldReadme(line)).toBeGreaterThan(0);
  });
  // A `{` that opens no group (an array literal, a case pattern, an extglob) must not keep the `)` after it from closing its subshell: what feeds a shell or sudo -s is still the whole subshell.
  test.each(['( a=( { ); echo "$x"; true ) | sh', '( a=( { ); echo "$x"; true ) | node -', '( a=( { ); echo "$x"; true ) | sudo -s', '( echo "$x"; a=( { ) ) | sh', 'echo "$y" | ( echo a | ( a=( { ) ); sudo -s )',
    '( case "$1" in ({) true;; esac; echo "$x"; true ) | sh', '( ls !( { ); echo "$x"; true ) | sh', '( [[ ( { ) ]]; echo "$x"; true ) | sh', '( for x in a; do a=( { ); done; echo "$x"; true ) | sh',
    "sh -c '( a=( { ); echo \"$x\"; true ) | node'", '( echo "$x"; ( a=( { ) ); true ) | perl'])("%s holds a changed README", (line) => {
    expect(heldReadme(line)).toBeGreaterThan(0);
  });
  // A chain of launchers longer than the walk cap holds wide as it stands, whatever it launches: the cap fails closed (a README alone is held), and a hook of twelve thousand launchers is read in bounded time (before the cap it took over thirty seconds).
  const chain = (unit: string, n: number, tail: string): string => unit.repeat(n) + tail;
  test.each([
    chain("flock f ", 17, 'cat "$x" | cat'), chain("flock f ", 40, 'cat "$x"'), chain("flock f timeout 5 ", 20, 'foo "$x" | cat'), chain("cross-env A=1 ", 20, 'cat "$x"'), chain("env-cmd ", 20, 'cat "$x" | cat'),
    chain("dotenv -- ", 20, 'echo "$x" > o'), chain("flock f ", 20, 'sh -c "$x" | cat'), chain("nohup flock f ", 20, 'cat "$(curl x)"'),
  ])("a long launcher chain holds wide: %s", (line) => {
    expect(heldReadme(line)).toBeGreaterThan(0);
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Behind one launcher, a long run of table wrappers, and a long run of `)` with only brace groups open, are read in time that grows with the length (each took tens of seconds at this size).
  test.each([
    ["wrappers behind one launcher", "flock f " + "timeout 5 ".repeat(25000) + 'cat "$x" | cat'],
    ["closing parentheses over open braces", "{ ".repeat(125000) + ") ".repeat(125000) + 'cat "$x" | cat'],
  ])("a long hook of %s is read in bounded time", (_name, line) => {
    const lap = lapTimer();
    heldReadme(line);
    expect(lap()).toBeLessThan(3000);
  }, ROW_TIMEOUT_MS);
  test("a hook of twelve thousand launchers is read in bounded time and holds", () => {
    const line = chain("flock f timeout 5 ", 12000, 'foo "$x" | cat');
    const lap = lapTimer();
    const n = heldReadme(line);
    const ms = lap();
    expect(n).toBeGreaterThan(0);
    expect(ms).toBeLessThan(3000);
  }, ROW_TIMEOUT_MS);
  // The command's own release for a plain operand is kept.
  test.each(['env-cmd cat README.md | cat', 'flock f cat "$x" | cat'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-599: an unresolved sudo option word reads like -s or -i", () => {
  // `sudo -"$f"` can be `sudo -s` or `sudo -i`, which run a shell (sudo 1.9 manual, -s and -i: with no command the shell reads its standard input, with one the words are concatenated into its -c text). No sudo runs on the hosts here: the ground truth is the manual, not a run.
  // The bare lines held; the piped ones released. Fails on: the unresolved-flag clause of the sudoShell read in stageHazard (install-closure.ts).
  test.each(['echo "$x" | sudo -"$f"', 'echo a | sudo -"$f" cat "$y"', 'echo "$x" | sudo -"$f"x', 'echo "$x" | sudo -"$f" -u root', 'echo a | sudo -"$(c)" cat "$y"',
    // $f can be u or g: sudo then takes `cat` as the user or group and runs the next word as the command, a changed file of the package here. Held on the base too (the literal file word holds): kept as held.
    'echo "$x" | sudo -"$f" cat sub/x.js', 'sudo -"$f" cat sub/x.js'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each(['echo "$x" | sudo -"$f" cat README.md', 'echo "$x" | sudo -u root cat README.md', 'echo "$x" | sudo -u "$f" cat README.md', 'echo a | sudo -"$f"', 'sudo -"$f" cat README.md', 'echo a | sudo FOO="$x" cat README.md', 'echo "$x" | sudo FOO="$y"'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-601: a shell read by its upper-case name, by a relative path to the system, or one the reader did not list reads its standard input as sh does", () => {
  // A piped stage that is a shell or an interpreter with no script reads the text the pipe feeds it, and an expansion the line cannot resolve may be any text. These spellings of the same runners were released: the name compared without folding the case (a case-insensitive file system runs SH as sh), ash, mksh and yash were listed for the sink reader but not for the stage reader, csh, tcsh and osascript (which read their program from standard input) were in neither, and `env --un ../../../../bin/sh` was read as a package file (a path that climbs to a system bin directory is that runner).
  // Fails on: stageHazard (install-closure.ts), the name fold before STAGE_RUNNER, the runners STAGE_RUNNER lists, the relative system path in systemRunner, and envUnsetNamesCommand's use of the same list.
  const RUNNERS = ["SH", "Bash", "ZSH", "ash", "mksh", "yash", "csh", "tcsh", "osascript", "CSH"];
  test.each([
    ...RUNNERS.flatMap((r) => [`echo "$x" | env --un ${r}`, `echo "$x" | env --un /bin/${r}`, `echo "$x" | env --unset /usr/bin/${r}`]),
    ...["ash", "mksh", "yash", "csh", "tcsh", "osascript", "SH"].map((r) => `echo "$x" | ${r}`),
    'echo "$x" | env --un ../../../../../bin/sh', 'echo "$x" | env --un ../../bin/bash', 'echo "$x" | env --un ../../../usr/bin/zsh', 'echo "$x" | env --un ../../../bin/CSH',
    'echo "$x" | env --un /bin/SH -s', 'echo "$x" | env --un ash -s',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // The same spellings with no pipe held already (the variable is an operand of the runner): named, not changed.
  test.each(['SH "$x"', 'ash "$x"', 'csh "$x"', 'osascript "$x"', 'env --un /bin/SH "$x"', 'env --un ../../../../../bin/sh "$x"', 'mksh "$x"', 'yash "$x"'])("unpiped %s held before too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    'echo "$x" | env --un cat', 'echo "$x" | env --un /bin/cat', 'echo "$x" | env --un ../../../bin/cat', 'echo "$x" | cat', 'echo "$x" | /bin/cat',
    'echo "$x" | ./sh script.sh', 'echo "$x" | env --un ./sh script.sh', 'echo "$x" | env --un ../sh script.sh', 'echo "$x" | env --un ./ash script.sh', 'echo "$x" | env --un SHX', 'echo "$x" | env --un shell',
    'echo "$x" | env --un /bin/SH script.sh',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-605: a launcher named by a path outside the system's bin directories is a file of the package, so its unresolved operand holds piped", () => {
  // The stage loop walks a launcher (nohup, env, sudo, nice, timeout, chrt, arch ...) by its base name, so `./nohup cat "$x"` read as `nohup cat "$x"` and the plain cat behind it released the piped line, though `./nohup` is a file of the package that may run what its argument names (the same line with no pipe holds). The walk stays as it was (`/usr/local/bin/sudo -s` still reads its options), and the path word is also held as an unnamed command word when it is not in one of the system's standard bin directories: /bin, /sbin, /usr/bin, /usr/sbin, /usr/local/bin, /usr/local/sbin, /opt/homebrew/bin, /opt/homebrew/sbin.
  // Fails on: pathLauncher in stageHazard (install-closure.ts), the front loop's path test and the hold it adds after the cheap tests.
  const DIRS = ["./", "sub/", "node_modules/.bin/", "/opt/x/", "../", "/tmp/pkg/"];
  const LAUNCHED = ['nohup cat "$x"', 'env cat "$x"', 'sudo cat "$x"', 'nice cat "$x"', 'timeout 5 cat "$x"', 'time cat "$x"', 'exec cat "$x"', 'command cat "$x"', 'chrt 1 cat "$x"', 'arch -arm64 cat "$x"', 'stdbuf -o0 cat "$x"', 'setsid cat "$x"'];
  test.each(DIRS.flatMap((d) => LAUNCHED.map((l) => `echo "$x" | ${d}${l}`)))("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // /local/bin and /local/sbin are no standard directories (only usr/local/... is): a path word there is a file of the package.
  test.each(['echo "$x" | /local/bin/nohup cat "$x"', 'echo "$x" | /local/sbin/sudo cat "$x"', 'echo "$x" | /local/bin/env cat "$x"'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // The same line with no pipe held on the parent: named, not changed.
  test.each(['./nohup cat "$x"', 'sub/sudo cat "$x"', '/opt/x/nice cat "$x"', './env cat "$x"'])("unpiped %s held before too", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // The walk is kept: these held on the parent (the launcher's own option, read from the path word) and still hold.
  const WALKED = ['sudo -s', 'sudo -i', 'sudo -E -s', 'env --unset bash', 'env -i --unset sh', 'timeout --foo 5 sh x.sh', 'chrt 1', 'arch -arm64'];
  test.each(["/usr/local/bin/", "/opt/homebrew/bin/", "./", "node_modules/.bin/", "/opt/x/", "/usr/bin/"].flatMap((d) => WALKED.map((l) => `echo "$x" | ${d}${l}`)))("%s holds as on the parent", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    ...["/usr/bin/", "/bin/", "/usr/local/bin/", "/opt/homebrew/bin/", "/sbin/", "/usr/sbin/", "/usr/local/sbin/", "/opt/homebrew/sbin/"].flatMap((d) => ['nohup cat "$x"', 'env cat "$x"', 'nice cat "$x"', 'timeout 5 cat "$x"', 'sudo cat "$x"'].map((l) => `echo "$x" | ${d}${l}`)),
    'echo "$x" | nohup cat "$x"', 'echo "$x" | env cat "$x"', 'echo "$x" | ./nohup cat', 'echo "$x" | ./env cat README.md', 'echo "$x" | sub/sudo cat README.md', 'echo "$x" | ./timeout 5 cat README.md',
    'x=$(./nohup echo "$y")', 'x=$(sub/env cat "$f")',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-608: a runner named by an absolute path outside the system's bin directories is a file of the package, so its unresolved operand holds piped", () => {
  // A shell or interpreter named by any absolute path was read as the system's runner (`/opt/x/sh x.sh "$x"` read as `sh x.sh "$x"`), and a bare runner with a script operand releases piped, so the line released though `/opt/x/sh` is a file of the package that may run what its argument names (the same line with no pipe holds). An absolute path is the system's runner only in one of the system's standard bin directories (the ones a launcher named by a path is read against); a relative path that climbs to one (`../../bin/sh`) stays the system's runner.
  // Fails on: stageHazard (install-closure.ts), the hold for a runner named by an absolute path outside STD_BIN with an unresolved variable operand in a pipe stage.
  const ALL = ["file other/y.js", "file sub/x.js"]; // the whole hold: every changed file
  const RUNNERS = ["sh", "bash", "zsh", "dash", "ash", "python3", "perl", "ruby", "deno", "php", "SH", "Bash"];
  const ABS = ["/opt/x/", "/tmp/pkg/", "/local/bin/", "/opt/homebrew/lib/"];
  test.each([
    ...ABS.flatMap((d) => RUNNERS.map((r) => `echo "$x" | ${d}${r} x.sh "$x"`)),
    'echo "$x" | nohup /opt/x/sh x.sh "$x"', 'echo "$x" | env /tmp/pkg/bash x.sh "$x"', 'echo "$x" | timeout 5 /opt/x/python3 x.py "$x"', 'echo "$x" | flock /tmp/l /opt/x/sh x.sh "$x"',
    '( /opt/x/sh x.sh "$x" )', '( /tmp/pkg/bash x.sh "$x" ) | cat', '/opt/x/sh x.sh "$x" | cat',
  ])("%s holds", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  // Path-named launchers and commands behind a pipe with an unresolved operand (`./flock`, `./xargs`, `./busybox`, `./cross-env`, `./dotenv`, `./cat`, `./sh x.sh "$x"`) already hold on the parent: pinned here across the directories a package file may sit in.
  const DIRS = ["./", "sub/", "node_modules/.bin/", "/opt/x/", "../", "/tmp/pkg/"];
  const NAMED = ['flock /tmp/l cat "$x"', 'xargs cat "$x"', 'busybox cat "$x"', 'cross-env cat "$x"', 'dotenv cat "$x"', 'cat "$x"', 'sh x.sh "$x"'];
  // A runner from an absolute directory (`/opt/x/sh x.sh "$x"`) is in the rows above: it released on the parent.
  test.each(DIRS.flatMap((d) => NAMED.filter((l) => !(d.startsWith("/") && l.startsWith("sh "))).map((l) => `echo "$x" | ${d}${l}`)))("%s held before too", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  test.each(['/opt/x/sh x.sh "$x"', '/tmp/pkg/bash x.sh "$x"', '{ /tmp/pkg/bash x.sh "$x"; }'])("unpiped %s held before too", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  // The system's runner and the bare name keep their reading; a package path with no variable operand and a substitution body are not pipe stages with an unresolved operand.
  test.each([
    ...["/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/", "/sbin/", "/usr/sbin/", "../../bin/", "../../../usr/bin/", ""].flatMap((d) => ["sh", "bash", "python3", "perl", "SH"].map((r) => `echo "$x" | ${d}${r} x.sh "$x"`)),
    'echo "$x" | /opt/x/sh x.sh', 'echo hi | /opt/x/sh', 'echo "$x" | /opt/x/bash x.sh README.md', 'x=$(/opt/x/sh x.sh "$y")',
    'echo "$x" | /usr/bin/xargs cat "$x"', 'echo "$x" | /bin/cat "$x"', 'echo "$x" | xargs cat "$x"', 'echo "$x" | cat "$x"', 'echo "$x" | flock /tmp/l cat "$x"',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });

  // A package path word gets no system tool's exemption by its base name: the build tools' exempt names, the safe flags of a named tool and env's number after an unset name are read only for a bare name or a path in a standard directory.
  // Fails on: bareVar in stageHazard, the base-name exemption, SAFE_FLAG_SUB and the number exemption read for a package path word.
  test.each([
    'echo "$x" | ./patch-package "$x"', 'echo "$x" | /opt/x/patch-package "$x"', 'echo "$x" | sub/node-pre-gyp "$x"', 'echo "$x" | node_modules/.bin/prebuild-install "$x"', 'echo "$x" | ../node-gyp-build "$x"',
    'echo "$x" | ./cmake -DCMAKE_BUILD_TYPE="$x"', 'echo "$x" | ./ninja -j"$x"', 'echo "$x" | /opt/x/cmake -DCMAKE_BUILD_TYPE="$x"', 'echo "$x" | sub/ninja -j"$x"',
    'echo "$x" | env -u A ./123 "$x"', 'echo "$x" | env -u A /opt/x/1.5 "$x"',
  ])("%s holds", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  test.each([
    'echo "$x" | patch-package "$x"', 'echo "$x" | /usr/local/bin/patch-package "$x"', 'echo "$x" | node-pre-gyp "$x"',
    'echo "$x" | cmake -DCMAKE_BUILD_TYPE="$x"', 'echo "$x" | /usr/local/bin/cmake -DCMAKE_BUILD_TYPE="$x"', 'echo "$x" | ninja -j"$x"', 'echo "$x" | /opt/homebrew/bin/ninja -j"$x"',
    'echo "$x" | env -u A 123 "$x"',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // A standard directory spelled with a doubled slash or a `.` segment is that directory: its runner keeps the system's reading. A `..` is not resolved (a directory on the way may be a link), so a path with one is read as a package path and holds.
  // Fails on: the doubled slashes and `.` segments collapsed before the standard-directory test of the runner named by an absolute path.
  test.each(['echo "$x" | /bin/./sh x.sh "$x"', 'echo "$x" | /usr//bin/sh x.sh "$x"', 'echo "$x" | //bin/sh x.sh "$x"', 'echo "$x" | /./usr/bin/bash x.sh "$x"', 'echo "$x" | /usr/bin/.//./sh x.sh "$x"', 'echo "$x" | /usr/bin/./mksh x.sh "$x"', 'echo "$x" | /usr/bin/\\./sh x.sh "$x"'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  test.each(['echo "$x" | /usr/bin/../bin/sh x.sh "$x"', 'echo "$x" | /opt/x/../../usr/bin/sh x.sh "$x"', 'echo "$x" | /../bin/sh x.sh "$x"', 'echo "$x" | /tmp/pkg/../../bin/sh x.sh "$x"', 'echo "$x" | /usr/bin/../../opt/x/sh x.sh "$x"', 'echo "$x" | /bin/../opt/x/sh x.sh "$x"', 'echo "$x" | /usr/bin/./../lib/sh x.sh "$x"', 'echo "$x" | /usr/bin/sub/sh x.sh "$x"'])("%s holds", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  // The parent held these, and they still hold: no other reading changes with the runner's. A standard directory spelled another way, a `..` in the path, a name with a backslash or a suffix, and an arithmetic operand of any command word other than an absolute runner keep the parent's reading.
  // Fails on: a normalised path or the constant-arithmetic mark read anywhere but the absolute-runner hold.
  test.each([
    'echo "$x" | /tmp/pkg/../../bin/cat "$x"', 'echo "$x" | /tmp/pkg/../../bin/xargs cat "$x"', 'echo "$x" | /tmp/../bin/cat "$x"',
    `echo "$x" | /usr/bin/./'\\cat' "$x"`, 'echo "$x" | /usr/bin/./foo\\\\cat "$x"', 'echo "$x" | /usr/bin/./cat@evil "$x"',
    'echo "$x" | ./cat $((1+))', 'echo "$x" | ./xargs cat $((2#9))', 'echo "$x" | ./cat "$((10#abc))"', 'echo "$x" | ./cat "$((1/0))"',
    'echo "$x" | ./foo "$((1+2))"', 'echo "$x" | ./nohup cat "$((1<<2))"', 'echo "$x" | foo "$((1+2))"', 'echo "$x" | ./xargs cat "$((1+2))"', 'echo "$x" | ./foo "$((2#101*017))"',
    'echo "$x" | /usr/bin/./cat "$x"', 'echo "$x" | /usr/./bin/xargs cat "$x"', 'echo "$x" | /usr/\\bin/./cat "$x"', 'echo "$x" | /usr//bin/cmake -DCMAKE_BUILD_TYPE="$x"',
  ])("%s held before too", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  // An arithmetic expansion of constants only is no unresolved variable for the absolute-runner hold: the line is released as with a plain number (`/opt/x/sh x.sh 3`), as on the parent. Arithmetic that reads a name, a positional parameter or a substitution holds.
  // Fails on: the constant-arithmetic mark of a word (shellStages) and its use in the absolute-runner hold.
  test.each(['echo "$x" | /opt/x/sh x.sh "$((1+2))"', 'echo "$x" | /opt/x/sh x.sh $((3*(4-1)))', 'echo "$x" | /opt/x/sh x.sh 3', 'echo "$x" | /opt/x/sh x.sh "$((0x1f))"', 'echo "$x" | /opt/x/sh x.sh "$((0X10 + 1))"', 'echo "$x" | /opt/x/sh x.sh "$((16#ff))"', 'echo "$x" | /tmp/pkg/bash x.sh "$((2#101*017))"', 'echo "$x" | /opt/x/sh x.sh "$((64#@_))"'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  test.each(['echo "$x" | /opt/x/sh x.sh "$((x+1))"', 'echo "$x" | /opt/x/sh x.sh "$(( $1 + 1 ))"', 'echo "$x" | /opt/x/sh x.sh "$(( $(id -u) ))"', 'echo "$x" | /opt/x/sh x.sh "$((1+2))$x"', 'echo "$x" | /opt/x/sh x.sh "$((a))"', 'echo "$x" | /opt/x/sh x.sh "$((1+2))" "$y"', 'echo "$x" | /opt/x/sh x.sh "$((0x1f + y))"', 'echo "$x" | /opt/x/sh x.sh "$((16#$y))"', 'echo "$x" | /opt/x/sh x.sh "$((x16#ff))"', 'echo "$x" | /opt/x/sh x.sh "$((0x1fy))"', 'echo "$x" | /opt/x/sh x.sh ${x:-1}'])("%s holds", (line) => {
    expect(held(line)).toEqual(ALL);
  });

  // In double quotes a backslash before a character other than $, `, ", \ or a newline stays in the word, and the reader drops it: a word with a backslash in double quotes is never taken for a standard directory, so it holds as a package path (no standard tool's name has one of those characters). Unquoted, the shell drops the backslash too (`/usr/bin/\./sh` runs /usr/bin/./sh): that word keeps the system's reading.
  // Fails on: the backslash mark of a word (shellStages) and its use in the standard-directory test of the command word.
  test.each(['echo "$x" | "/usr/\\bin/./cat" "$x"', 'echo "$x" | "/usr/\\bin/cat" "$x"', 'echo "$x" | "/bin/\\sh" x.sh "$x"', 'echo "$x" | "/usr/\\bin/cmake" -DCMAKE_BUILD_TYPE="$x"', 'echo "$x" | "/usr/bin\\/cat" "$x"', 'echo "$x" | /usr/"\\bin"/sh x.sh "$x"'])("%s holds", (line) => {
    expect(held(line)).toEqual(ALL);
  });
  // A runner in a standard directory keeps the system's reading whichever list names it.
  // Fails on: the absolute-runner hold read for a standard directory.
  test.each(['echo "$x" | /bin/mksh x.sh "$x"', 'echo "$x" | /usr/bin/yash x.sh "$x"', 'echo "$x" | /usr/local/bin/csh x.sh "$x"', 'echo "$x" | /bin/tcsh x.sh "$x"', 'echo "$x" | A="a\\b" /bin/sh x.sh "$x"', 'echo "$x" | B="\\q" /usr/bin/cat "$x"', 'echo "$x" | "/usr/bin/cat" "$x"', 'echo "$x" | /bin/cat "/usr/\\bin"'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

// Only test/setup.js changes, and a package script runs it (`npm run setup`): an unresolved command word may be that line, so the hold reads the test files too.
const testHeld = (hook: string): string[] => {
  const base = { "package.json": JSON.stringify({ name: "x", version: "1", scripts: { postinstall: hook, setup: "node test/setup.js" } }) };
  return prepass("npm", map({ ...base, "test/setup.js": "1" }), map({ ...base, "test/setup.js": "evil()" })).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
};

describe("OUP-588: a heredoc fed to a shell runs its unresolved expansion as a command, as a shell's -c body does", () => {
  // `sh -c '$x'` held test/setup.js; the same text as a heredoc fed to sh released it (the heredoc reader read the body for moves only, not for an unresolved command).
  // Fails on: the heredoc branch of movesRunCore (install-closure.ts), which reads a body fed to a shell with bodyEvalsExpansion as a -c body is read.
  test.each([
    "sh <<'X'\n$x\nX", "sh <<'X' | cat\n$x\nX", "sh <<'X'\ntimeout 5 $x\nX", "sh <<'X' | cat\ntimeout 5 $x\nX", "sh <<'X'\nnice $x\nX", "sh <<X\n$x\nX", "bash <<'X'\n$x\nX",
    "sh -s <<'X'\n$x\nX", "sh <<-'X'\n\t$x\n\tX", "sh <<'X'\ntrue\n$x\nX", "sh <<'X'\nnode -e \"$x\"\nX",
    // The body piped on from a producer stage into the shell. Fails on: the pipeText branch of movesRunCore.
    "cat <<'X' | sh\n$x\nX", "cat <<'X' | bash -s\ntimeout 5 $x\nX",
  ])("%s holds test/setup.js, as sh -c does", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  test.each(["sh -c '$x'", "sh -c '$x' | cat", "sh -c 'timeout 5 $x' | cat", "$x", "sh <<<'$x'", "sh <<'X'\nsh -c '$x'\nX"])("%s held test/setup.js before too", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  // Controls: a heredoc whose body runs no unresolved command reads no test file, as before.
  test.each(["sh <<'X'\necho \"$a\"\nX", "sh <<'X'\necho hi\nX", "sh <<'X'\ntimeout 5 echo \"$a\"\nX", "sh <<'X' | cat\necho \"$HOME\"\nX", "cat <<'X'\n$x\nX", "cat <<'X' | sh\necho \"$a\"\nX"])("control: %s reads no test file", (line) => {
    expect(testHeld(line)).toEqual([]);
  });
  // The body counts only when it is the shell's program: its standard input (fd 0, the last redirect of fd 0 wins), with no -c string and no -n.
  // Fails on: stdinDoc and shellNoExec in movesRunCore (install-closure.ts).
  test.each([
    "sh -c true <<'X'\n$x\nX", "sh -n <<'X'\n$x\nX", "bash -n <<'X'\n$x\nX", "sh -en <<'X'\n$x\nX", "sh 3<<'X'\n$x\nX", "sh <<'X' < /dev/null\n$x\nX", "sh <<'X' 0< /dev/null\n$x\nX",
    "sh <<'X' 3<<'Y'\ntrue\nX\n$x\nY",
  ])("control: %s reads no test file (the body is not the shell's program)", (line) => {
    expect(testHeld(line)).toEqual([]);
  });
  test.each(["sh < /dev/null <<'X'\n$x\nX", "sh 0<<'X'\n$x\nX", "sh -e <<'X'\n$x\nX", "sh -s -- -n <<'X'\n$x\nX"])("%s holds test/setup.js (the heredoc is the program)", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  // A producer feeds its heredoc on only when it copies its standard input (cat with no file, `cat -`, tee), and only to a consumer whose standard input is the pipe.
  // Fails on: the copier test of the producer and the consumer's own stdin test in movesRunCore.
  test.each(["true <<'X' | sh\n$x\nX", "echo <<'X' | sh\n$x\nX", "cat <<'X' | sh <<'Y'\n$x\nX\necho ok\nY", "cat <<'X' | sh < /dev/null\n$x\nX", "cat README.md <<'X' | sh\n$x\nX", "cat <<'X' | sh -c true\n$x\nX"])("control: %s reads no test file", (line) => {
    expect(testHeld(line)).toEqual([]);
  });
  test.each(["cat - <<'X' | sh\n$x\nX", "tee <<'X' | sh\n$x\nX", "cat -u <<'X' | sh\n$x\nX", "cat <<'X' 3<<'Y' | sh\n$x\nX\ntrue\nY"])("%s holds test/setup.js", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  // An unquoted heredoc is read as the outer shell hands it on: `\$` is `$`, `\`` is a backtick, a backslash-newline joins the lines. Fails on: the unquoted-body reading of stripHeredocs.
  test.each(["sh <<X\n\\$x\nX", "cat <<X | sh\n\\$x\nX", "nice /bin/bash -s <<X\n\\$x\nX", "true | sh <<X\n\\$x\nX", "sh <<-X\n\t\\$x\n\tX", "sh <<X\nnode -e \\\n\"$x\"\nX"])("%s holds test/setup.js", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  test.each(["sh <<'X'\n\\$x\nX", "sh <<X\necho \\$x\nX"])("control: %s reads no test file (`\\$x` reaches the shell as a literal word)", (line) => {
    expect(testHeld(line)).toEqual([]);
  });
  // The fd-0 heredoc is the program when another fd has one too, before or after it. Fails on: stdinDoc.
  test.each(["sh <<'X' 3<<'Y'\n$x\nX\ntrue\nY", "sh 3<<'Y' <<'X'\ntrue\nY\n$x\nX", "sh <<'X' 2<<'Y'\n$x\nX\ntrue\nY"])("%s holds test/setup.js", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  // Only the delimiter alone on its line ends a heredoc: `true ` (a trailing blank) is a line of the body. Fails on: the delimiter test of stripHeredocs.
  test.each(["sh <<'true'\ntrue \n$x\ntrue", "sh <<'true'\ntrue\t\n$x\ntrue"])("%s holds test/setup.js", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  // A line that is the delimiter only once its trailing blanks are cut, or once an unquoted heredoc joins a backslash-newline, is read both ways: the lines after it stay
  // commands (the parent's reading) and the scan is unsure (every file is read). Fails on: the trimmed-match and joined-match tests of stripHeredocs.
  test.each([
    ["cat <<'X'\nX \nsh -c '$x'\nX", ["file other/y.js", "file sub/x.js"], ["file test/setup.js"]],
    ["cat <<'X'\nX \ncd sub; node x.js\nX", ["file other/y.js", "file sub/x.js"], ["file test/setup.js"]],
    ["cat <<true\ntr\\\nue\ntrue \nsh -c '$x'\ntrue", ["file other/y.js", "file sub/x.js"], ["file test/setup.js"]],
    ["cat <<true\ntr\\\nue\nsh -c '$x'\ntrue", ["file other/y.js", "file sub/x.js"], ["file test/setup.js"]],
    ["sh <<'X'\nX\t\nnode sub/x.js\nX", ["file other/y.js", "file sub/x.js"], ["file test/setup.js"]],
  ] as const)("%s holds every file", (line, files, tests) => {
    expect(held(line)).toEqual([...files]);
    expect(testHeld(line)).toEqual([...tests]);
  });
  // Controls: a delimiter line with no trailing blank, and a quoted heredoc's backslash-newline (no join), read as before.
  test.each(["cat <<'X'\necho hi\nX\necho ok", "cat <<'true'\ntr\\\nue\ntrue\necho ok"])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
    expect(testHeld(line)).toEqual([]);
  });
  // printf and echo make a `$` or a backtick from an escape (`\044`, `\x24`, `\0140`): the text they pipe into a shell may be any expansion. Fails on: the escape test of the producer's words.
  test.each(["printf '\\044x\\n' | sh", "printf '\\044x\\n' | bash -s", "printf '\\x24x' | sh", "echo -e '\\x24x' | sh", "echo '\\0044x' | sh"])("%s holds test/setup.js", (line) => {
    expect(testHeld(line)).toContain("file test/setup.js");
  });
  test.each(["printf 'echo hi\\n' | sh", "printf '%s\\n' hi | sh"])("control: %s reads no test file", (line) => {
    expect(testHeld(line)).toEqual([]);
  });
  // A wrapper in front of a shell's -c holds what the bare shell holds, on both fixtures (pinned: equal on the parent).
  test.each(["nice", "nice -n 5", "timeout 5", "timeout --sig KILL 5", "stdbuf -o0", "caffeinate", "arch -arm64", "setsid", "chrt 1", "ionice -c 3"].flatMap((w) => [`${w} sh -c "$x" | cat`, `${w} sh -c '$x' | cat`]))("%s holds what the unwrapped line holds", (line) => {
    const bare = line.replace(/^.*?(sh -c)/, "$1");
    expect(testHeld(line)).toEqual(testHeld(bare));
    expect(testHeld(line)).toContain("file test/setup.js");
    expect(held(line)).toEqual(held(bare));
  });
});

describe("OUP-588: the wrapper table's unique long prefixes, and the spellings one system rejects", () => {
  // timeout takes a unique prefix of a long option (`--sig`, `--s`, `--k`, `--fore`), as the system timeout does here (a throwaway script ran behind each): the step reaches the command.
  // Fails on: the unique-prefix match of wrapStep's long options (an exact match only, or a prefix taken when two options share it).
  test.each([
    [["timeout", "--sig", "KILL", "5", "sh"], 4], [["timeout", "--s", "KILL", "5", "sh"], 4], [["timeout", "--k", "2", "5", "sh"], 4], [["timeout", "--s=KILL", "5", "sh"], 3],
    [["timeout", "--fore", "5", "sh"], 3], [["timeout", "--p", "5", "sh"], 3], [["nice", "--adj", "5", "sh"], 3], [["stdbuf", "--out", "L", "sh"], 3],
  ] as const)("%p steps to %p", (w, j) => {
    expect(wrapStep(w[0], [...w], 1)).toBe(j);
  });
  // An empty or unknown long name stops the step.
  test.each([[["timeout", "--", "5", "sh"], 3], [["timeout", "--x", "5", "sh"], undefined], [["timeout", "--fore=1", "5", "sh"], undefined]] as const)("%p reads %p", (w, j) => {
    expect(wrapStep(w[0], [...w], 1)).toBe(j);
  });
  test.each(["timeout --sig KILL 5", "timeout --s KILL 5", "timeout --k 2 5", "timeout --s=KILL 5"].flatMap((w) => [`${w} sh -c '$x' | cat`, `${w} sh -c "$x" | cat`]))("%s holds", (line) => {
    const bare = line.replace(/^.*?(sh -c)/, "$1");
    expect(held(line)).toEqual(held(bare));
    expect(held(line)).toEqual(["file other/y.js", "file sub/x.js"]);
    expect(testHeld(line)).toEqual(testHeld(bare));
    expect(testHeld(line)).toEqual(["file test/setup.js"]);
  });
  // A prefix two long options share is no option the table takes (`--cl` is ionice's --class and --classdata): the step stops, and the line holds as with an option the table does not know.
  // Fails on: the hits.length test of wrapStep (a prefix taken when two options share it).
  // `--class` is a prefix of --classdata too: the table reads it as shared and stops the step, and the line holds as with an option it does not know (the parent's reading, kept).
  test.each([[["ionice", "--cl", "3", "sh"], undefined], [["ionice", "--class", "3", "sh"], undefined], [["ionice", "--classd", "3", "sh"], 3], [["timeout", "--f", "5", "sh"], 3]] as const)("%p reads %p", (w, j) => {
    expect(wrapStep(w[0], [...w], 1)).toBe(j);
  });
  test.each(["ionice --cl 3 sh -c '$x' | cat", "ionice --cl 3 echo \"$a\" | cat", "ionice --class 3 echo \"$a\" | cat"])("%s holds every file", (line) => {
    expect(held(line)).toEqual(["file other/y.js", "file sub/x.js"]);
    expect(testHeld(line)).toEqual(["file test/setup.js"]);
  });
  test("ionice --cl 3 sh -c '$x' | cat holds the test file", () => {
    expect(testHeld("ionice --cl 3 sh -c '$x' | cat")).toEqual(["file test/setup.js"]);
  });
  // The same prefixes around a plain body stay released: a prefix the table did not step would hold the line (an option it does not know holds the stage).
  test.each(["timeout --sig KILL 5", "timeout --s KILL 5", "timeout --k 2 5"].flatMap((w) => [`${w} sh -c 'echo "$a"' | cat`, `${w} echo "$a" | cat`]))("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // The system nice takes no long option, its stdbuf no long option and its arch no `--`, and `timeout 5 -- x` runs a command named `--`: the GNU tools take nice --adjustment and
  // stdbuf --output, so the table keeps them. Each line below runs nothing on this system, yet it holds: the safe direction, kept (a reading that released a line because a tool
  // rejects its spelling would release it where another system's tool runs it).
  // The table's own reading of them: the GNU spellings step to the command word; arch steps past `--`; timeout's duration is followed by its command word, here `--`.
  // Fails on: the long value options of nice and stdbuf, the `--` step of wrapStep, timeout's operand step.
  test.each([
    [["nice", "--adj=5", "x"], 2], [["nice", "--adjustment=5", "x"], 2], [["stdbuf", "--output=L", "x"], 2], [["arch", "--", "x"], 2], [["timeout", "5", "--", "x"], 2],
  ] as const)("%p steps to %p", (w, j) => {
    expect(wrapStep(w[0], [...w], 1)).toBe(j);
  });
  test.each(["nice --adj=5 $x", "nice --adjustment=5 $x", "stdbuf --output=L $x", "arch -- $x", "timeout 5 -- $x", "nice --adj=5 sh -c '$x'", "arch -- sh -c '$x'"].flatMap((l) => [l, `${l} | cat`]))("%s holds every file", (line) => {
    expect(held(line)).toEqual(["file other/y.js", "file sub/x.js"]);
    expect(testHeld(line)).toEqual(["file test/setup.js"]);
  });
});

describe("OUP-583 B: a script path behind flock is read as the command of a piped stage", () => {
  // flock FILE CMD runs CMD after its own options and the lock file operand; the sink reader did not step it, so `flock /tmp/l ./sub/x.js "$x" | cat` released.
  // Fails on: unwrapSink's wrapper step (flock is not in the WRAP_STEP table).
  const wr = ["flock /tmp/l", "flock -x /tmp/l", "flock -n /tmp/l", "flock -w 5 /tmp/l", "flock -w5 /tmp/l", "flock -xn /tmp/l", "flock --exclusive /tmp/l", "flock --timeout=5 /tmp/l", "flock -E 3 /tmp/l", "flock -o /tmp/l", "flock -s /tmp/l"];
  test.each(wr.flatMap((w) => [`sh -c '${w} ./sub/x.js "$x"'`, `${w} ./sub/x.js "$x"`]))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // An option the table does not know (-c takes the command as a string, so no command word follows the file) stops the step: the piped line still holds the file the command names.
  test.each(["flock --bogus /tmp/l ./sub/x.js", "flock -c 'true' /tmp/l ./sub/x.js"].flatMap((l) => [l, `sh -c '${l.replace(/'/g, "'\\''")}'`]))("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toContain("file sub/x.js");
  });
  test.each(wr.flatMap((w) => [`sh -c '${w} echo "$a"' | cat`, `${w} echo "$a" | cat`]))("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-607: a path named like a runner, fish, lua, pwsh, a glob and a shell's -s read the piped text they are fed", () => {
  // `env --un ../../bin/sh` reads its standard input as sh does, but the relative system path was matched as written, so a path that reaches the same directory spelled another way (a doubled or `.` segment, an inner `..`, a directory in another case on a case-insensitive disk, /usr/local/bin) was read as a package file with no operand and released.
  // The spelling is not normalised (a normalised system runner would release lines the package reading holds): the path stays a package file, and a package file named like a runner is read on as that runner as well.
  // Fails on: the path branch of stageHazard, which reads a runner's name on to the runner's own reading.
  test.each([
    "../../x/../bin/sh", "..//bin/sh", "../.././bin/sh", ".././../bin/sh", "../../bin//sh", "../../bin/./sh", "../../BIN/sh", "../../Usr/Bin/sh", "../../../usr/local/bin/sh",
    "../x/../../bin/sh", "../../opt/homebrew/bin/bash",
  ])('echo "$x" | env --un %s holds', (p) => {
    expect(held(`echo "$x" | env --un ${p}`).length).toBeGreaterThan(0);
  });
  // A spelling of a relative system path that the climb test does not read as written stays a package file: its variable operand holds piped, as on the parent, though the canonical `../../bin/sh x.sh "$y"` releases.
  // The reader keeps the hold where it cannot be sure of a spelling: an option the runner reading does not know (`-Z`, `--weird`) cannot then release the line either.
  // Fails on: the relative system path in stageHazard read only as written (a normalised spelling read as the system runner releases these).
  test.each([
    ...["..//bin/sh", "../.././bin/sh", ".././../bin/sh", "../../bin//sh", "../../bin/./sh", "../../BIN/sh", "../../Usr/Bin/sh", "../../../usr/local/bin/sh", "../../opt/homebrew/bin/bash"].map((p) => `echo "$x" | ${p} x.sh "$y"`),
    'echo "$x" | ..//bin/sh -Z arg "$y"', 'echo "$x" | ../../BIN/SH --weird arg "$y"', 'echo "$x" | ../bin//python --weird arg "$y"',
  ])("%s holds, as on the parent", (line) => {
    expect(held(line)).toEqual(["file other/y.js", "file sub/x.js"]);
  });
  // A runner behind `env --un fish` (or lua, pwsh, a quoted word): the word is NAME to GNU env and the command to BSD env. Both readings are kept, so the runner behind it holds as on the parent.
  // Fails on: addUnsetReadings, which adds the BSD reading of these words as one more stage instead of the walk taking it in place of the GNU one.
  test.each(['echo "$x" | env --un fish env --un sh', 'echo "$x" | env --un lua env --un sh', 'echo "$x" | env --un pwsh env --un sh', 'echo "$x" | env --un FISH env --un sh', `echo "$x" | env --un 'X*' /usr/bin/env --un /bin/sh`, 'echo "$x" | env --un [s]h env --un sh'])("%s holds, as on the parent", (line) => {
    expect(held(line)).toEqual(["file other/y.js", "file sub/x.js"]);
  });
  // A package file named like a runner (`./lib/sh`) behind env --un: the stage reader returned at the path word, though the same path with no env --un holds (the sink reader reads it as sh).
  // Fails on: the path branch of stageHazard, which now reads a runner's name on to the runner's own reading.
  // `env --un ./sh` was a control that released; `echo "$x" | ./sh` holds, and so does it now.
  test.each(['echo "$x" | env --un ./sh', 'echo "$x" | env --un ./lib/sh', 'echo "$x" | env --un ../x/bin/sh', 'echo "$x" | env --un ./lib/sh -s', 'echo "$x" | env --un ./lib/node'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // fish, lua and pwsh with no script read their program from standard input (`-` names it as well).
  // Fails on: STDIN_RUNNER in stageHazard and envUnsetMayRun (the BSD reading addUnsetReadings adds).
  test.each(['echo "$x" | fish', 'echo "$x" | lua', 'echo "$x" | pwsh', 'echo "$x" | fish -i', 'echo "$x" | lua -', 'echo "$x" | pwsh -', 'echo "$x" | pwsh -NoProfile -Command -', 'echo "$x" | /usr/local/bin/fish', 'echo "$x" | env --un fish', 'echo "$x" | env --un /usr/bin/lua', 'echo "$x" | FISH'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Controls, held on the parent too: a path with an inner `..` is a package file (its leading directory, or a directory that may be a link into the package), and its variable operand holds piped.
  test.each(["./sub/../../bin/sh", "sub/../../bin/sh", "./a/b/../../../bin/sh", "sub/../../../usr/bin/bash"])('echo "$x" | %s x.sh "$y" stays held (a package file)', (p) => {
    expect(held(`echo "$x" | ${p} x.sh "$y"`).length).toBeGreaterThan(0);
  });
  test.each(["../x/../bin/sh", "../node_modules/.bin/../../bin/sh", "../../x/../bin/sh", "../x/../../bin/sh"])('echo "$x" | %s x.sh "$y" stays held (a package file)', (p) => {
    expect(held(`echo "$x" | ${p} x.sh "$y"`).length).toBeGreaterThan(0);
  });
  // A command word with an unquoted glob (`[s]h`, `../../bin/[s]h`) may expand to a runner: fed text the line cannot resolve, it holds, behind env --un too.
  // Fails on: the glob test of the stage word in stageHazard and envUnsetMayRun.
  test.each(['echo "$x" | [s]h', 'echo "$x" | ../../bin/[s]h', 'echo "$x" | env --un ../../bin/[s]h', 'echo "$x" | env --un ..//bin/[s]h', 'echo "$x" | env --un [s]h', 'echo "$x" | /bin/s?', 'echo "$x" | /usr/bin/ba*'])("%s holds", (line) => {
    expect(held(line)).toEqual(["file other/y.js", "file sub/x.js"]);
  });
  // A shell given -s, `-` or /dev/stdin, and an interpreter given `-`, read their program from standard input with operands after it, as the same stage with no env --un is read.
  // Fails on: the stage reader's runner branch, which now asks readsStdin and interpReadsStdin.
  test.each(['echo "$x" | env --un ..//bin/sh -s -- arg', 'echo "$x" | env --un ..//bin/sh /dev/stdin', 'echo "$x" | env --un .././../bin/node - arg', 'echo "$x" | env --un sh -s -- arg', 'echo "$x" | env --un sh /dev/stdin', 'echo "$x" | env --un /bin/node - arg'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // fish, lua and pwsh are read by their own options: a value of an option is skipped, `-` (and pwsh's `-Command -`, `-File -`) is standard input, a code option, a script or a version option reads none.
  // Fails on: stdinProgram (install-closure.ts).
  test.each(['echo "$x" | fish -C true', 'echo "$x" | fish --init-command=true', 'echo "$x" | lua - arg', 'echo "$x" | lua -i', 'echo "$x" | lua -l m', 'echo "$x" | pwsh -ExecutionPolicy Bypass -Command -', 'echo "$x" | pwsh -File -', 'echo "$x" | pwsh -NoLogo -WorkingDirectory /tmp', 'echo "$x" | fish -Ctrue', 'echo "$x" | fish -C"echo hi"', 'echo "$x" | lua -lm'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each(['echo "$x" | fish --version', 'echo "$x" | fish -v', 'echo "$x" | fish --command=true', 'echo "$x" | fish -c true', 'echo "$x" | fish -n', 'echo "$x" | pwsh -Version', 'echo "$x" | pwsh -Command Get-Date', 'echo "$x" | pwsh -c true', 'echo "$x" | pwsh -Help', 'echo "$x" | lua -v', 'echo "$x" | lua -e "print(1)"',
    'echo "$x" | fish -c"echo hi"', 'echo "$x" | fish -ctrue', 'echo "$x" | fish -ic"echo hi"', 'echo "$x" | lua -e"print(1)"'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // A runner named by a package path or a relative system path is read as the runner itself: `bash -c true` and `node -e 1` piped hold on the parent, and so do these spellings now (no narrower than the plain name).
  test.each(["bash -c true", "node -e 1"].flatMap((c) => [`echo "$x" | ${c}`, `echo "$x" | env --un ${c}`, `echo "$x" | env --un ../../bin/${c}`, `echo "$x" | env --un ../../BIN/${c}`, `echo "$x" | ./lib/${c}`, `echo "$x" | env --un ./lib/${c}`]))("%s holds, as the plain runner does", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Controls. A package path stays a package file after the normalising (`./bin/sh`, `./x/../bin/sh`, `../scripts/bin/sh`, `../bin/../x/sh` reach no system directory): a variable operand behind it holds piped.
  test.each(["./sh", "./bin/sh", "./x/../bin/sh", "../scripts/bin/sh", "../bin/../x/sh", "sub/../../x/sh"])('control: echo "$x" | %s x.sh "$y" stays held (a package file)', (p) => {
    expect(held(`echo "$x" | ${p} x.sh "$y"`).length).toBeGreaterThan(0);
  });
  test.each([
    'echo "$x" | fish x.fish', 'echo "$x" | lua x.lua', 'echo "$x" | pwsh -File x.ps1', 'echo "$x" | fish -c "echo hi"',
    'echo "$x" | env --un ./sh script.sh', 'echo "$x" | env --un ../scripts/bin/sh script.sh', 'echo "$x" | env --un ../../BIN/sh script.sh', 'echo "$x" | env --un cat', 'echo "$x" | env --un ../../../BIN/cat',
    'echo "$x" | "[s]h" x.sh', 'echo "$x" | env --un ../../bin/sh x.sh arg', 'echo "$x" | lua x.lua -',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});
