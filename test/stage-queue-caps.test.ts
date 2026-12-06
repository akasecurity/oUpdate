// The stage pass runs each distinct piped line once (the cap counts lines, not the paths that reach them), and the lines waiting for a
// replay never number more than the cap: the line that would be the 257th is held when it is read, not after the queue has grown past it.
import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const details = (a: FileMap, b: FileMap) => prepass("npm", a, b).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
const pkg = (scripts: Record<string, string>, version = "1.0.0") => files({ "package.json": JSON.stringify({ name: "p", version, scripts }) });

describe("the stage pass counts each distinct piped line once", () => {
  // Fails on: the push into todo in runStageJobs, where every line a stage queues is added again, so a line reached by six scripts counts six times.
  // Six scripts each run the same 50 piped lines and then script y: 59 distinct lines, 308 paths to them.
  const graph = (y: string) => {
    const sc: Record<string, string> = { postinstall: "cross-env npm run a | cat", a: Array.from({ length: 6 }, (_, i) => `cross-env npm run s${i} | cat`).join("\n"), y };
    for (let i = 0; i < 6; i++) sc["s" + i] = [...Array.from({ length: 50 }, (_, k) => `echo ${k} | cat`), "cross-env npm run y | cat"].join("\n");
    return sc;
  };
  test("a graph of 59 distinct lines reached 308 ways is not held by the stage count", () => {
    const d = details(pkg(graph("echo 0")), pkg(graph("echo 1")));
    expect(d).not.toContain("stage count > 256");
    expect(d).toContain("script y");
  });
  test("more than 256 distinct lines still hold", () => {
    const wide = (y: string) => {
      const sc = graph(y);
      sc.s0 = [...Array.from({ length: 300 }, (_, k) => `echo w${k} | cat`), "cross-env npm run y | cat"].join("\n");
      return sc;
    };
    expect(details(pkg(wide("echo 0")), pkg(wide("echo 1")))).toContain("stage count > 256");
  });
});

describe("the lines waiting for a replay never pass the cap", () => {
  const line = (n: number) => `sh -c 'echo $X | cat && node . # ${n}'`;
  // A later hold of another kind (70 substitutions in one line) is set after the queue is full: it reports only when the full queue was not held first.
  const subs = `echo $X ${Array.from({ length: 70 }, (_, i) => `$(echo ${i})`).join(" ")}`;
  const run = (n: number) => {
    const hook = [...Array.from({ length: n }, (_, i) => line(i)), subs].join("; ");
    return details(pkg({ postinstall: hook }), pkg({ postinstall: hook }, "1.0.1"));
  };
  // Fails on: the insert into the waiting map in addLooseJob, where the cap is checked only when the queue is replayed, after the read went on.
  // Each of these lines waits as four lines for every three of them (the line and its replays): 192 of them fill the queue to 256.
  test("the 257th waiting line is held where it is read", () => expect(run(193)).toEqual(["stage count > 256"]));
  test("a queue of 256 lines is not held before the line that follows", () => expect(run(192)).toEqual(["stage count: 71 substitution texts > 64"]));
});

describe("a hold met while a stage's waiting lines are collected keeps its reason", () => {
  const line = (n: number) => `sh -c 'echo $X | cat && node . # ${n}'`;
  const subs = `echo $X ${Array.from({ length: 70 }, (_, i) => `$(echo ${i})`).join(" ")}`;
  const many = (base: number) => Array.from({ length: 190 }, (_, i) => line(base + i)).join("; ");
  // Fails on: the loop over sc.looseJobs in runStageJobs, which goes on to the next stage line after the full queue held the package,
  // so the later stage's own hold (the substitution count) takes the place of the first reason.
  // One stage line per hook. The first stage line queues about 253 waiting lines, the second pushes the queue past 256, and the third holds on its own.
  const run = (v: string) =>
    pkg(
      { preinstall: "cross-env npm run a | cat", install: "cross-env npm run b | cat", postinstall: "cross-env npm run c | cat", a: many(0), b: many(1000), c: subs },
      v,
    );
  test("the full queue is the reason, not the later stage's hold", () => expect(details(run("1.0.0"), run("1.0.1"))).toEqual(["stage count > 256"]));
});
