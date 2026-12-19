import { describe, expect, test } from "bun:test";
import { shellBodies } from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// Every reader of a shell's code (the unpiped dispatch, the stage dispatch of a piped or replayed line, the depth cut) picks the body with one
// shared helper: the same shell list (fish, ash, mksh and yash included), fish's --command, mksh's -T value, and the option-aware pick.
const enc = new TextEncoder();
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc.encode(v)]));
// A main moved x.js -> y.js between two byte-identical files: only the `node .` that script a runs tells the two sides apart.
const holds = (scripts: Record<string, string>, main2: string): boolean => {
  const mk = (v: string, main: string): FileMap =>
    files({ "package.json": JSON.stringify({ name: "p", version: v, main, scripts }), "x.js": "console.log(1)\n", "y.js": "console.log(1)\n" });
  return prepass("npm", mk("1.0.0", "x.js"), mk("1.0.1", main2)).hard.some((s) => s.kind === "install-script");
};
const moved = (scripts: Record<string, string>): boolean => holds(scripts, "y.js");
const same = (scripts: Record<string, string>): boolean => holds(scripts, "x.js");

describe("a shell stage of a piped or replayed line follows the script its body runs", () => {
  test.each([
    // Fails on: dispatchScriptStages' shell branch, which took the word right after -c as the body (`pipefail`, `-`, `-x`) and knew sh, bash, dash, zsh and ksh only.
    `bash -co pipefail 'npm run a' | cat`,
    `bash -c -o pipefail 'npm run a' | cat`,
    `sh -c - 'npm run a' | cat`,
    `bash -c -x 'npm run a' | cat`,
    `fish -c 'npm run a' | cat`,
    `fish --command 'npm run a' | cat`,
    `fish --command='npm run a' | cat`,
    `mksh -c -T /dev/tty1 'npm run a' | cat`,
    `mksh -cT /dev/tty1 'npm run a' | cat`,
    `echo $X | cat && bash -co pipefail 'npm run a'`,
    `echo $X | cat && fish --command 'npm run a'`,
  ])("%s", (line) => {
    expect(moved({ postinstall: line, a: "node ." })).toBe(true);
    expect(same({ postinstall: line, a: "node ." })).toBe(false);
  });
  test("a script a piped line runs: fish -c in it", () => expect(moved({ postinstall: "cross-env npm run w | cat", w: `fish -c 'npm run a'`, a: "node ." })).toBe(true));
});

describe("an unpiped shell line reads the body the shared pick gives", () => {
  test.each([
    // Fails on: dispatch's shell reading (dispatchSh), which took a lone `-` after -c as the body, read no value of mksh's -T (before -c it took the
    // value as the script), and never read fish's -c or --command.
    `sh -c - 'npm run a'`,
    `mksh -c -T /dev/tty1 'npm run a'`,
    `mksh -T /dev/tty1 -c 'npm run a'`,
    `fish -c 'npm run a'`,
    `fish --command='npm run a'`,
  ])("%s", (line) => {
    expect(moved({ postinstall: line, a: "node ." })).toBe(true);
    expect(same({ postinstall: line, a: "node ." })).toBe(false);
  });
});

describe("controls: a clean body stays released", () => {
  // The value of -o is no body for the unpiped reading: `pipefail` is not run as a command.
  test.each([`bash -co pipefail 'npm run safe'`, `bash -c -x 'npm run safe'`, `sh -c - 'npm run safe'`, `sh -c 'echo "$a"' | cat`])("%s", (line) => {
    const base = { "package.json": JSON.stringify({ name: "x", version: "1", scripts: { postinstall: line, safe: 'echo "$a"' } }), "README.md": "a" };
    const o = files({ ...base, "sub/x.js": "1" });
    const n = files({ ...base, "sub/x.js": "changed()" });
    expect(prepass("npm", o, n).hard.filter((s) => s.kind === "install-script")).toEqual([]);
  });
});

describe("past the depth limit a replayed shell line is judged by its body", () => {
  const nest = (inner: string, n: number): string => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `sh -c "${s.replace(/[\\"]/g, "\\$&")}"`;
    return s;
  };
  const cut = (inner: string): boolean => moved({ postinstall: `echo $X | cat && ${nest(inner, 6)}` });
  test.each([
    // Fails on: cutRisk's shell test (SHELL_NAME), which knew sh, bash, dash, zsh and ksh only: any other shell was a program that may run anything.
    `mksh -c 'echo $X; true'`,
    `fish --command 'echo $X; true'`,
  ])("%s releases, as sh -c does", (inner) => expect(cut(inner)).toBe(false));
  test.each([`mksh -cT /dev/tty1 'echo $X; node .'`, `fish --command='echo $X; node .'`, `bash -co pipefail 'echo $X; node .'`, `sh -c -- 'echo $X; true'`])(
    "control: %s stays held",
    (inner) => expect(cut(inner)).toBe(true),
  );
});

describe("a piped line of sh -c nested past the stage reader's cut still holds", () => {
  const nest = (inner: string, n: number): string => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `sh -c "${s.replace(/[\\"]/g, "\\$&")}"`;
    return s;
  };
  // Fails on: the shell branch of dispatchScriptStages when it skips the as-written read of a bare `sh -c 'body'` at the cut too (depth < 4
  // there): the stage reader stops at that depth, and only the as-written read takes the line on to the depth limit, which holds.
  test.each([
    `${nest("node .", 5)} | cat`,
    `${nest("node .", 6)} > /dev/null`,
    `true && ${nest("node .", 6)} | cat`,
  ])("%s", (line) => expect(moved({ postinstall: line })).toBe(true));
});

describe("the -c body is picked by an option walk from the first word", () => {
  // Fails on: shellBodies' option reading. zsh takes the letters after an o as the option's name (`-ocbases`, `-xocshnullglob`): they are no flag
  // group with a value word, and a name with a c in it is no -c; the old pick took the next word as -ocbases' value and the body was never run.
  test.each([`zsh -c -ocbases -o pipefail 'npm run a'`, `zsh -ochaselinks -o pipefail -c 'npm run a'`])("piped: %s", (line) => {
    expect(moved({ postinstall: `${line} | cat`, a: "node ." })).toBe(true);
    expect(same({ postinstall: `${line} | cat`, a: "node ." })).toBe(false);
  });
  test.each([`zsh -c -ocbases -o pipefail 'npm run a'`, `zsh -ochaselinks -o pipefail -c 'npm run a'`, `zsh -xocshnullglob -c 'npm run a'`])("unpiped: %s", (line) => {
    expect(moved({ postinstall: line, a: "node ." })).toBe(true);
    expect(same({ postinstall: line, a: "node ." })).toBe(false);
  });
  // Fails on: the zsh option reading when it took a capital O like o. In zsh -O is a plain flag (no value, no name): -Oc, -xOc and -cO run the body.
  test.each([`zsh -Oc 'npm run a'`, `zsh -xOc 'npm run a'`, `zsh -Ocochaselinks 'npm run a'`, `zsh -cO 'npm run a'`, `zsh -c -O 'npm run a'`])("zsh -O is no option with a value: %s", (line) => {
    for (const l of [line, `${line} | cat`]) {
      expect(moved({ postinstall: l, a: "node ." })).toBe(true);
      expect(same({ postinstall: l, a: "node ." })).toBe(false);
    }
  });
});

describe("shellBodies, the option-aware pick a reader that runs the body takes", () => {
  test("zsh: the letters after an o are the option's name, and a name with a c in it is no -c", () => {
    expect(shellBodies(["zsh", "-c", "-ocbases", "-o", "pipefail", "BODY"], true)).toEqual(["BODY"]);
    expect(shellBodies(["zsh", "-ochaselinks", "-o", "pipefail", "-c", "BODY"], true)).toEqual(["BODY"]);
    expect(shellBodies(["zsh", "-xocshnullglob", "-c", "BODY"], true)).toEqual(["BODY"]);
    expect(shellBodies(["zsh", "-ocbases", "script.sh"], true)).toEqual([]);
    for (const ws of [["zsh", "-Oc", "BODY"], ["zsh", "-xOc", "BODY"], ["zsh", "-Ocochaselinks", "BODY"], ["zsh", "-cO", "BODY"], ["zsh", "-c", "-O", "BODY"]]) expect(shellBodies(ws, true)).toEqual(["BODY"]);
    expect(shellBodies(["bash", "-O", "extglob", "-c", "BODY"], true)).toEqual(["BODY"]);
  });
  test("bash: --init-file and --rcfile take the next word whole, even one that looks like a flag group", () => {
    expect(shellBodies(["bash", "--init-file", "-cO", "-o", "pipefail", "-c", "BODY"], true)).toEqual(["BODY"]);
    expect(shellBodies(["bash", "--rcfile", "-cO", "-c", "BODY"], true)).toEqual(["BODY"]);
  });
});

describe("zsh's option names in the unpiped dispatch (dispatchSh)", () => {
  // A script s.sh runs `node .`, which reads the package's main: only a moved main tells a held line from a released one.
  const ran = (hook: string): { moved: boolean; same: boolean } => {
    const mk = (v: string, main: string): FileMap =>
      files({ "package.json": JSON.stringify({ name: "p", version: v, main, scripts: { postinstall: hook } }), "x.js": "console.log(1)\n", "y.js": "console.log(1)\n", "s.sh": "node .\n" });
    const held = (m2: string): boolean => prepass("npm", mk("1.0.0", "x.js"), mk("1.0.1", m2)).hard.some((x) => x.kind === "install-script");
    return { moved: held("y.js"), same: held("x.js") };
  };
  // Fails on: dispatchSh reading the zsh flag group with the other shells' rule: `-ocbases` has a c in the option's name, so it was read as a -c and the script s.sh as the
  // command string, and `-ocshnullglob` as -s: the script was never read.
  test.each([`zsh -ocbases s.sh`, `zsh -ochaselinks s.sh`, `zsh -ocshnullglob s.sh`, `zsh -xocshnullglob s.sh`, `zsh -o cbases s.sh`, `zsh -ocbases -o pipefail s.sh`, `/bin/zsh -ocbases s.sh`, `env /bin/zsh -ocbases s.sh`, `zsh +ocbases s.sh`, `zsh +xocshnullglob s.sh`, `bash -O extglob s.sh`])("%s runs the script", (line) => {
    expect(ran(line)).toEqual({ moved: true, same: false });
    expect(ran(`${line} | cat`)).toEqual({ moved: true, same: false });
  });
  // Fails on: the zsh values count for the -c group: `-ocbases` takes no next word, so the body is the word after the -c that follows.
  test.each([`zsh -ocbases -c 'node .'`, `zsh -ocbases -o pipefail -c 'node .'`, `zsh -c -ocbases 'node .'`, `zsh -xocshnullglob -c 'node .'`, `zsh -ocbases -c -o pipefail 'node .'`])("%s runs the body", (line) => {
    expect(ran(line)).toEqual({ moved: true, same: false });
  });
  // Fails on: a `+c` read as no code word: zsh, bash and dash run the body of `+c` like `-c`, and the parent held `+cO -s` only because it counted the O as taking a word.
  test.each([`zsh +cO -s 'node .'`, `zsh +c -O -s 'node .'`, `zsh +xcO -s 'node .'`, `zsh +c 'node .'`, `bash +c 'node .'`, `zsh +ccO -s 'node .'`])("%s runs the body", (line) => {
    expect(ran(line)).toEqual({ moved: true, same: false });
    expect(ran(`${line} | cat`)).toEqual({ moved: true, same: false });
  });
  // A .js file of the package changed: a stdin script (-s) may run it, so such a line holds although no named script moved.
  const heldJs = (hook: string): boolean => {
    const mk = (v: string, c: string): FileMap => files({ "package.json": JSON.stringify({ name: "p", version: v, main: "x.js", scripts: { postinstall: hook } }), "x.js": "console.log(1)\n", "sub/z.js": c, "s.sh": "echo hi\n" });
    return prepass("npm", mk("1.0.0", "1"), mk("1.0.1", "changed()")).hard.some((x) => x.kind === "install-script");
  };
  // Fails on: readsStdin / dispatchSh counting zsh's O or an o-name as taking the next word, which swallowed the -s (the old count held `zsh -O -s 'node .'` only by taking 'node .' as a script it
  // did not hold), and on dispatchSh's -s branch widening nothing.
  test.each([`zsh -O -s 'node .'`, `zsh -xO -s 'node .'`, `zsh +O -s 'node .'`, `zsh -ocbases -s 'node .'`, `zsh -xoc -s 'node .'`, `zsh -socbases 'node .' s.sh`, `zsh -s 'node .'`, `bash -s 'node .'`])("%s reads a script from stdin", (line) => {
    expect(heldJs(line)).toBe(true);
    expect(heldJs(`${line} | cat`)).toBe(true);
  });
  // Fails on: `+c` read as a code flag for every shell: ksh, mksh and yash turn the flag off with +c, so the operand is the script they run.
  test.each([`ksh +c s.sh`, `ksh +xc s.sh`, `mksh +c s.sh`, `yash +c s.sh`, `/bin/ksh +c s.sh`, `env ksh +c s.sh`, `ksh +c -- s.sh`])("%s runs the script", (line) => {
    expect(ran(line)).toEqual({ moved: true, same: false });
  });
  // Fails on: zshGroup's O as a plain flag: -O has no value and ends no flag group.
  test.each([`zsh -O s.sh`, `zsh +O s.sh`, `zsh -xO s.sh`, `zsh -cO 'node .'`, `zsh -Oc 'node .'`])("zsh %s: O takes no word", (line) => {
    expect(ran(line)).toEqual({ moved: true, same: false });
  });
  // Fails on: the stdin readers (readsStdin, scriptOperand) reading zsh's groups with the other shells' rule: a script file after zsh's O or an o-name is the operand the
  // producer's shell runs, and +c is a code word.
  test.each([`echo "$x" | zsh -O s.sh`, `echo "$x" | zsh -ocbases s.sh`, `echo "$x" | zsh -ocshnullglob s.sh`, `echo "$x" | zsh +c 'node .'`, `echo "$x" | zsh -Oc 'node .'`])("fed: %s", (line) => {
    expect(ran(line).moved).toBe(true);
    expect(ran(line).same).toBe(false);
  });
  // Fails on: dispatchSh's no-script branch widening nothing: a zsh that reads its script from stdin (`zsh -O -o pipefail`: O takes no word, pipefail is -o's name) holds as bare `zsh` does.
  test.each([`zsh -O -o pipefail`, `zsh -xO -o pipefail`, `zsh +O +o pipefail`, `zsh -ocbases -o pipefail`, `zsh -oxtrace -o pipefail`, `zsh -o pipefail`])("%s reads a script from stdin", (line) => {
    expect(heldJs(line)).toBe(true);
    expect(heldJs(`${line} | cat`)).toBe(true);
  });
  // Fails on: readsStdin ending at a `+c` group: dash runs the `+c` string and then reads stdin too.
  test.each([`cat s.sh | dash +c -s 'echo hi'`, `cat s.sh | sh +c -s 'echo hi'`, `cat s.sh | dash -s +c 'echo hi'`])("fed: %s", (line) => {
    expect(ran(line).moved).toBe(true);
  });
  // Fails on: the stdin readers reading zsh's O as taking a word, with the shell as the consumer of a producer's script.
  test.each([`cat s.sh | zsh -O -o pipefail`, `cat s.sh | zsh +O +o pipefail`, `cat s.sh | zsh -ocbases -o pipefail`])("fed: %s", (line) => {
    expect(ran(line).moved).toBe(true);
  });
  // Fails on: shellCodeFlag's shell list: sh, dash and ash read a +c group as a code word (the string is the body, not a script they hold), and zsh's `+Oc` too.
  test.each([`sh +c 'node .'`, `dash +c 'node .'`, `ash +c 'node .'`, `zsh +Oc -c 'node .' | cat`, `cat s.sh | zsh +Oc -c 'node .'`, `echo 'node ./x.js' | zsh +c -s 'node .'`, `echo x | bash +c 'node .'`])("%s runs the body", (line) => {
    expect(ran(line).moved).toBe(true);
    expect(ran(line).same).toBe(false);
  });
  // Fails on: a + group with an o in it read as a code word for sh and bash: the o takes a word, so the line holds as it did (the parent widened on the script it did not hold).
  test.each([`sh +ocbases -c 'node .'`, `bash +co pipefail 'node .'`])("%s holds as before", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: the stage reader (runnerFlags and its option loop) taking zsh's O for a flag with a value and a + group for the script: the word after is a computed script, which holds as bare `zsh "$x"` does.
  test.each([`zsh -O "$x" | cat`, `zsh +cO "$x" | cat`, `(zsh -O "$x")`, `(env zsh +cO "$x")`, `zsh +x "$x" | cat`, `zsh -ocbases "$x" | cat`, `bash +x "$x" | cat`, `zsh +o pipefail +cO "$x" | cat`, `(zsh +o pipefail +cO "$x")`, `echo "$x" | zsh +o pipefail +cO "$x"`, `zsh -xo pipefail +Oc "$x" | cat`, `zsh +xo pipefail +cO "$x" | cat`, `zsh -xo pipefail "$x" | cat`, `bash -xo pipefail "$x" | cat`, `bash +O extglob +c "$x" | cat`, `zsh -ocbases -o pipefail "$x" | cat`, `zsh +o cbases "$x" | cat`])("%s holds a computed script", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: the stage reader skipping the taint check of a flag group's option-name words: a substitution after `-xo` or `+o` is a word the scan cannot read, so the line holds
  // whatever the script it runs. (heldJs: a changed .js file is what a widened line holds; the script s.sh itself reads only `node .`.)
  test.each([`bash -xo "$(cat f)" s.sh | cat`, `zsh +o "$(cat f)" ./s.sh | cat`, `zsh -xo $(cat f) s.sh | cat`, `bash -xo pipefail s.sh | cat`, `zsh +o pipefail ./s.sh | cat`])("%s", (line) => {
    // The first three name an option with a substitution and hold; the last two name it plainly and read only s.sh.
    expect(heldJs(line)).toBe(line.includes("$("));
  });
  // Fails on: shellBodies' `+c` as a code word: the string after `+c --` (or after `+c`) is the body, for the shells that read +c.
  test("shellBodies reads +c as a code word for sh, bash, dash, zsh and ash, not for ksh", () => {
    for (const sh of ["zsh", "bash", "dash", "sh", "ash"]) {
      expect(shellBodies([sh, "+c", "--", "BODY"], true)).toEqual(["BODY"]);
      expect(shellBodies([sh, "+c", "BODY"], true)).toEqual(["BODY"]);
    }
    expect(shellBodies(["ksh", "+c", "BODY"], true)).toEqual([]);
  });
  // Fails on: the non-zsh o rule applied to ksh93, mksh and yash: they read the letters after an o as the option's name too (`ksh -opipefail s.sh` runs s.sh, `-xopipefail` likewise), so
  // a computed word after such a group is the script and holds; a script file after it is run. bash, sh and dash take the next word for each o and stay as they were.
  test.each([`ksh -opipefail "$x" | cat`, `ksh -onoglob "$x" | cat`, `ksh -xopipefail "$x" | cat`, `mksh -opipefail "$x" | cat`, `yash -opipefail "$x" | cat`, `ksh -oo "$x" | cat`])("%s holds a computed script", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  test.each([`ksh -opipefail s.sh`, `ksh -xopipefail s.sh`, `mksh -opipefail s.sh`, `yash -onoglob s.sh`, `ksh -o pipefail s.sh`])("%s runs the script", (line) => {
    expect(ran(line)).toEqual({ moved: true, same: false });
    expect(ran(`${line} | cat`)).toEqual({ moved: true, same: false });
  });
  // Fails on: a lone `-` or `--` not ending a shell's options in the stage reader: after it the next word is the script (a file named -oo), not an option.
  test.each([`ksh -- "$x" | cat`])("%s", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: a piped-feed ksh with a script word that names no file: ksh93 runs it as a command line (`ksh -opipefail 'node .'` runs node), so the line holds as the unpiped one does.
  test.each([`echo "$x" | ksh -opipefail 'node .'`, `echo "$x" | ksh +opipefail 'node .'`, `echo "$x" | mksh -opipefail 'node .'`, `echo "$x" | yash -opipefail 'node .'`])("%s", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: the stage reader taking the very next word after a `+c` group for the body: the group's own option names and the options after it come first.
  test.each([`zsh +co pipefail "$x" s.sh | cat`, `zsh +co pipefail "$x" | cat`, `bash +c -- "$x" > out`, `dash +c -e "$x" | cat`, `zsh +c -o pipefail "$x" > out`, `zsh +xco pipefail "$x" > out`])("%s holds a computed body", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: flagBody counting only a trailing o of a flag group for bash, sh, dash and ash: `-ox NAME` takes a name word per o, so with the stage reader no longer reading "$x" as the script
  // the line is a shell that reads its script from stdin and holds.
  test.each([`bash -ox "$x" | cat`, `sh -ox "$x" | cat`, `bash -oT "$x" | cat`, `dash -opipefail "$x" | cat`, `bash -oo "$x" s.sh | cat`, `(bash -ox "$x")`, `dash -ox "$x" > out`, `command bash -ox "$x" | cat`])("%s holds", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: optNameGroup keeping the old count for a capital O in ksh, mksh and yash.
  test.each([`ksh +O s.sh "$x" | cat`, `ksh -Oo "$x" | cat`])("%s holds", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: the stage reader's option-name branch reading an unquoted expansion as one plain name: `$x` splits into a name and a script (`x="errexit evil.sh"`), so the line holds.
  test.each([`bash -xo $x s.sh | cat`, `bash -ox $x s.sh | cat`, `ksh -Ox $x s.sh | cat`, `zsh -Oo $x s.sh | cat`, `bash -o $x s.sh | cat`])("%s holds", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: the ksh/mksh/yash script word that names no file held only by a widen: ksh93 runs it as a command line, so it is read as a body and a pure main move (`node .` reads main) holds.
  test.each([
    `ksh -oc 'node .' | cat`, `(ksh -xoc 'node .')`, `ksh -oxtrace 'node .' | cat`, `cat s.sh | ksh -opipefail 'node .'`, `echo "$x" | ksh -xoc 'node .'`,
    `ksh -opipefail 'node .'`, `ksh 'node .' | cat`, `ksh 'node .'`, `mksh -oc 'node .' | cat`, `yash -opipefail 'node .'`,
  ])("%s runs the line", (line) => {
    expect(ran(line).moved).toBe(true);
    expect(ran(line).same).toBe(false);
  });
  // Control: a line with no code in it stays as before (a script file name the package lacks holds every lane, in the last block).
  test.each([`ksh -oc 'echo hi' | cat`])("control: %s", (line) => {
    expect(ran(line).moved).toBe(false);
  });
  // Fails on: the readers kept on the raw group (readsStdin -s, scriptOperand code and name counts, flagBody -s for ksh -O): a changed .js holds these lines.
  test.each([`cat s.sh | zsh -os missing.sh`, `echo "$x" | zsh +c s.sh`, `zsh -oc "$x" s.sh | cat`, `ksh -Os a b s.sh | cat`])("%s holds a changed file", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // A file of the package changed whose name starts with a dash: a shell given `-` or `--` runs it as the script, so the line holds with that file as the only change.
  const heldFile = (hook: string, file: string): boolean => {
    const mk = (v: string, c: string): FileMap => files({ "package.json": JSON.stringify({ name: "p", version: v, main: "x.js", scripts: { postinstall: hook } }), "x.js": "console.log(1)\n", [file]: c });
    return prepass("npm", mk("1.0.0", "node .\n"), mk("1.0.1", "node y.js\n")).hard.some((x) => x.kind === "install-script");
  };
  // Fails on: a lone `-` or `--` ending a shell's options with the next word, a file named like an option, taken for no script at all: the computed word after it is that file's argument.
  test.each([[`ksh - -oo "$x" | cat`, "-oo"], [`bash - -x "$x" | cat`, "-x"], [`dash - -x "$x" | cat`, "-x"], [`zsh -x - -x "$x" | cat`, "-x"], [`bash -- - "$x" | cat`, "-"], [`bash - - "$x" | cat`, "-"], [`bash - - s.sh "$x" | cat`, "-"], [`sh -- - s.sh "$x" | cat`, "-"], [`sh - +c "$x" | cat`, "+c"], [`sh -x - +c "$x" | cat`, "+c"], [`zsh - +c "$x" | cat`, "+c"], [`ksh - +c "$x" | cat`, "+c"]])("%s holds file %s", (line, file) => {
    expect(heldFile(line, file)).toBe(true);
  });
  // Fails on: the +c walk skipping option-name words an expansion can split into a name and a script (`bash +c -o $x s.sh`).
  test.each([`bash +c -o $x s.sh | cat`, `zsh +co $x s.sh | cat`, `zsh +xco $x s.sh | cat`, `zsh +c +o $x s.sh | cat`, `(zsh +co $x s.sh)`])("%s holds", (line) => {
    expect(heldJs(line)).toBe(true);
  });
  // Fails on: the +c walk indexing past the end of the words: a group whose option names or values are missing at the end of the line must not throw (it holds).
  test.each([`echo "$x" | zsh +co`, `echo "$x" | bash +c -o`, `bash +c -oo "$x" | cat`, `sh +c -oo $x | cat`])("%s does not throw and holds", (line) => {
    expect(() => heldJs(line)).not.toThrow();
    expect(heldJs(line)).toBe(true);
  });
  // Controls: a -s from stdin and a body with no script stay released, as for the other shells.
  test.each([`zsh -ocbases -s`, `zsh -ocshnullglob -c 'echo hi'`, `bash -ocbases s.sh`])("control: %s stays released", (line) => {
    expect(ran(line)).toEqual({ moved: false, same: false });
  });
});

describe("a shell line that runs a script file through an option-name group holds every lane", () => {
  const base = { "x.js": "console.log(1)\n", "y.js": "console.log(1)\n", "s.sh": "node .\n", "sub/z.js": "1", "README.md": "a" };
  const lane = (hook: string, o2: Record<string, string>, n2: Record<string, string>, m: [string, string]): boolean => {
    const pj = (v: string, main: string): string => JSON.stringify({ name: "p", version: v, main, scripts: { postinstall: hook } });
    return prepass("npm", files({ "package.json": pj("1.0.0", m[0]), ...o2 }), files({ "package.json": pj("1.0.1", m[1]), ...n2 })).hard.some((x) => x.kind === "install-script");
  };
  // moved main, changed script, changed .js file, changed README: the four lanes the sweep tells apart.
  const lanes = (hook: string): boolean[] => [
    lane(hook, base, base, ["x.js", "y.js"]),
    lane(hook, base, { ...base, "s.sh": "node y.js\n" }, ["x.js", "x.js"]),
    lane(hook, base, { ...base, "sub/z.js": "changed()" }, ["x.js", "x.js"]),
    lane(hook, base, { ...base, "README.md": "b" }, ["x.js", "x.js"]),
  ];
  // Fails on: dispatchSh reading a group's option names without keeping every lane held for the script file the line runs: `-ocbases` (zsh reads cbases as the option's name)
  // ran s.sh and released the .js lane, and ksh's `-xoc nope.sh` (a file the package does not hold) and zsh's `-xocshnullglob nope.sh` released the README lane.
  test.each([
    `/bin/zsh -ocbases -o pipefail s.sh`,
    `zsh -ocbases s.sh`,
    `zsh -ocbases -o pipefail s.sh | cat`,
    `env A=1 /bin/zsh -ocbases -o pipefail s.sh`,
    `ksh -xoc nope.sh > o`,
    `ksh -xoc nope.sh`,
    `ksh -oc nope.sh`,
    `mksh -xoc nope.sh > o`,
    `zsh -o cbases -xocshnullglob nope.sh | cat`,
    `zsh -xocshnullglob nope.sh`,
    // `command -p` in front: the flag is not the command word, so the shell reads its own options.
    `command -p zsh -oerrexit s.sh x.js | cat`,
    `command -p zsh -oerrexit s.sh x.js`,
    `command -p zsh -ocbases s.sh | cat`,
    `command -p ksh -xocbases s.sh`,
    `command -p ksh -oc nope.sh`,
    // The flags and repeats of `command`, and a brace group around it.
    `command -- zsh -O s.sh`,
    `command -p -- zsh -O s.sh`,
    `command -p -p zsh -O s.sh`,
    `command -p command zsh -O s.sh`,
    `{ command zsh -O s.sh; }`,
    `{ command -p zsh -xO s.sh; }`,
    `command -p -- ksh -xoc -x s.sh > o`,
    // A script the package does not hold (or one named by an unknown word) may run the package: the main lane holds too.
    `zsh -xO c s.sh`,
    `zsh +xxocbases c s.sh`,
    `ksh -xoc nope.sh a b`,
    `ksh -opipefail missing.sh`,
    // ksh does not take a word that starts with a dash as the option's name: `-xoc` is read as a group and s.sh runs.
    `ksh -o -xoc s.sh | cat`,
    `ksh -o -xoc s.sh`,
    `ksh +o -xoc s.sh`,
    `ksh -xo +xoc s.sh | cat`,
    `command -p ksh -o -xoc s.sh | cat`,
    // ksh93 takes the word after -o as the name unless it starts with a dash, and a code flag or -s after it may be a file's name: every lane holds.
    `command -p ksh -o -- -s -c 'node .'`,
    `ksh -o -- -s -c 'node .'`,
    `command -p ksh -vo -- -s +xoc -c 'node .'`,
    // A lone `-` ends the options, and a word after it is a file even when it looks like an option or a code flag.
    `zsh -oxtrace - -s`,
    `zsh -ocbases - -xoc`,
    `ksh -oc - -xoc`,
    `ksh -o -- -xoc`,
    `/bin/zsh -oxtrace - -s 'node .'`,
    `ksh -onoglob -x - -s s.sh`,
    `sh - s.sh`,
    // ksh93 runs a file when the word names one: a path or a word with a trailing space is no command line.
    `ksh -xoc ~/x.sh`,
    `ksh -xoc '/tmp/x y.sh'`,
    `ksh -xoc 's.sh '`,
    `zsh -ocbases '/tmp/x y.sh'`,
    // A word after the shell's options that names no file but resolves to a package file (`x` to x.js), a file named like an option after `--`, and `command` before a wrapper.
    `zsh +O x s.sh`,
    `zsh +O x s.sh | cat`,
    `ksh -- -oc 'node .' | cat`,
    `ksh -- -xoc 'node .'`,
    `command -p -- sudo /bin/zsh -O extglob s.sh`,
    `command -p -- exec -a x /bin/ksh -oxtrace s.sh`,
    // ksh's `-o --` then a lone `-`: the file named `-` runs. A wrapper the reading does not step through, with a shell behind it.
    `echo x | ksh -o -- -`,
    `chroot / zsh +O x s.sh | cat`,
    `watch zsh +O x s.sh | cat`,
    `command -p flock f zsh -O extglob s.sh > o`,
    `chroot / ksh -opipefail cbases s.sh > o`,
    `echo x | command -p caffeinate /bin/zsh -xO cbases s.sh`,
    `xargs /bin/zsh -ocbases s.sh`,
    `{ watch /bin/zsh -xo cbases +O x s.sh; } | cat`,
    `watch -n 1 /bin/zsh -o pipefail +O x s.sh | cat`,
    `ksh -opipefail missing.sh | cat`,
  ])("%s holds all four lanes", (line) => {
    expect(lanes(line)).toEqual([true, true, true, true]);
  });
});

describe("pinned lanes of the lines the follow-up's mutants changed", () => {
  const base = { "x.js": "console.log(1)\n", "y.js": "console.log(1)\n", "s.sh": "node .\n", "sub/z.js": "1", "README.md": "a" };
  const lane = (hook: string, o2: Record<string, string>, n2: Record<string, string>, m: [string, string]): boolean => {
    const pj = (v: string, main: string): string => JSON.stringify({ name: "p", version: v, main, scripts: { postinstall: hook } });
    return prepass("npm", files({ "package.json": pj("1.0.0", m[0]), ...o2 }), files({ "package.json": pj("1.0.1", m[1]), ...n2 })).hard.some((x) => x.kind === "install-script");
  };
  const lanes = (hook: string): boolean[] => [
    lane(hook, base, base, ["x.js", "y.js"]),
    lane(hook, base, { ...base, "s.sh": "node y.js\n" }, ["x.js", "x.js"]),
    lane(hook, base, { ...base, "sub/z.js": "changed()" }, ["x.js", "x.js"]),
    lane(hook, base, { ...base, "README.md": "b" }, ["x.js", "x.js"]),
  ];
  // moved main, changed script, changed .js file, changed README. Each row is a line a mutant of the shell dispatch read differently (the mutant's lanes differ from these):
  // a stage's renamed group or ksh ambiguity, the ksh operand rule, `command` flags and repeats and a brace group in front, a wrapper behind `command`, and a code word that stays narrowed.
  test.each<[string, boolean[]]>([
    [`echo "$x" | zsh -O extglob s.sh a b`, [true, true, true, true]],
    [`echo "$x" | zsh -oshnullglob s.sh`, [true, true, true, true]],
    [`echo "$x" | ksh -ochaselinks s.sh`, [true, true, true, true]],
    [`echo "$x" | mksh -ocbases s.sh`, [true, true, true, true]],
    [`echo "$x" | /bin/zsh -ocbases -o pipefail s.sh a b`, [true, true, true, true]],
    [`env A=1 ksh -o -c 'npm run a'`, [true, true, true, true]],
    [`command -p bash -xocbases s.sh | cat`, [false, true, true, true]],
    [`command -p bash +oerrexit "s.sh"`, [false, true, true, false]],
    [`command -p bash -ocbases -- "s.sh"`, [false, true, true, false]],
    [`ksh -s -o -x`, [true, true, true, true]],
    [`ksh -so -x | cat`, [true, true, true, true]],
    [`ksh -s -o -- x`, [true, true, true, true]],
    [`echo $x | ksh -o -x s.sh`, [true, true, true, true]],
    [`echo $x | ksh -o +x s.sh`, [true, true, true, true]],
    [`ksh -xo -o pipefail 'node .'`, [true, true, true, true]],
    [`ksh -xo -ochaselinks -c - 'npm run a'`, [true, true, true, true]],
    [`ksh -xo -ocbases -o pipefail`, [true, true, true, true]],
    [`ksh -xo +x -c 'node .'`, [true, true, true, true]],
    [`ksh -xo +ocbases -c -- 'npm run a'`, [true, true, true, true]],
    [`command -- sh s.sh`, [true, true, false, false]],
    [`command -p -- sh s.sh`, [true, true, false, false]],
    [`command -p command sh s.sh`, [true, true, false, false]],
    [`{ command -p sh s.sh; }`, [true, true, false, false]],
    [`command -p sudo zsh -c 'node .'`, [true, true, true, true]],
    [`command -p sudo sh -c 'node .'`, [true, true, true, true]],
    [`command -p -- env zsh -c 'node .'`, [true, true, true, true]],
    [`command -p sudo env sh s.sh`, [true, true, true, true]],
    [`command -p sudo npm run a`, [false, true, true, false]],
    [`command -p env FOO=1 node .`, [false, true, true, false]],
    [`command -p time node .`, [false, true, true, false]],
    [`command -p exec node .`, [false, true, true, false]],
    [`command -p sudo true`, [false, true, true, false]],
    [`command -p node .`, [false, true, true, false]],
    [`echo "$x" | /bin/zsh -Ocochaselinks -c 'node .'`, [true, true, true, false]],
    [`echo "$x" | env zsh -cO -c -- 'npm run a'`, [true, false, false, false]],
    [`ksh -xo -c -- 'npm run a' | cat`, [false, true, true, false]],
    [`mksh -o -c 'npm run a' > o`, [false, true, true, false]],
    [`ksh -ocbases -o cbases 'node .'`, [true, true, true, false]],
    [`ksh -ocbases -xo -c 'node .'`, [true, true, true, false]],
    [`ksh -ocbases - 'echo hi'`, [false, true, true, false]],
  ])("%s keeps its lanes", (line, want) => {
    expect(lanes(line)).toEqual(want);
  });
});

describe("a stage that runs a script file through a renamed group also reads the package's main", () => {
  // The held files of a changed script, with a main the line never names: a piped stage held by its renamed group reads the files the main reaches too, as the unpiped dispatch does.
  const heldFiles = (hook: string): string[] => {
    const b = { "x.js": "console.log(1)\n", "y.js": "console.log(1)\n", "s.sh": "node .\n" };
    const pj = (v: string): string => JSON.stringify({ name: "p", version: v, main: "x.js", scripts: { postinstall: hook, a: "node ." } });
    return prepass("npm", files({ "package.json": pj("1.0.0"), ...b }), files({ "package.json": pj("1.0.1"), ...b, "s.sh": "node y.js\n" })).hard.map((x) => x.detail ?? "").sort();
  };
  // Fails on: the stage reader's stageMain flag (set at its hold, read by the three callers): without it the stage held its files but never the main's.
  test.each([`echo "$x" | zsh -oshnullglob s.sh`, `echo "$x" | ksh -ochaselinks s.sh`, `echo "$x" | mksh -ocbases s.sh`, `echo "$x" | /bin/zsh -ocbases -o pipefail s.sh a b`])("%s", (line) => {
    expect(heldFiles(line)).toEqual(["file s.sh", "file y.js"]);
  });
});
