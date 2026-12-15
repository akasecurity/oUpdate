// Run by install-closure-scanner-gaps.test.ts in a fresh bun process (one per shape), so the timings are not those of a process that already
// holds the heap of a whole test run. Prints the best-of-3 (the two sizes of a sized shape: best of 5 to 15 in turns, more only while the ratio looks high) milliseconds of the key read and of provablyStatic as JSON.
import * as IC from "../src/install-closure.ts";

export const SHAPES: [string, (n: number) => string][] = [
  ["a run of $word", (n) => "x[`" + "$a".repeat(n / 2) + "`]"],
  ["a run of $ in a piece", (n) => "x[`" + "$".repeat(n) + "`]"],
  ["a run of ${word} holes", (n) => "x[`" + '${"a"}'.repeat(n / 6) + "`]"],
  ["a run of escaped holes", (n) => "x[`" + '${"\\\\"}'.repeat(n / 7) + "`]"],
  ["nested index brackets", (n) => "a[".repeat(n / 2) + "]".repeat(n / 2)],
  ["nested brackets that start with a string", (n) => 'a["x"+'.repeat(n / 6) + "b" + "]".repeat(n / 6)],
  ["many short indexes", (n) => 'a["b"+c];'.repeat(n / 9)],
  ["60,000 short indexes", () => 'a["b"+c];'.repeat(60_000)],
  ["60,000 nested closes", () => "a[".repeat(60_000) + "]".repeat(60_000)],
  ["60,000 nested closes with a piece in each", () => 'a["constr"+'.repeat(60_000) + "b" + "]".repeat(60_000)],
  ["60,000 sibling closes", () => "a[0]".repeat(60_000)],
  ["60,000 sibling closes with calls", () => 'a[f("x")]'.repeat(60_000)],
  ["an opener run", (n) => "x[" + '"['.repeat(n / 2)],
];
// The smaller of the wall time and the CPU time since the call (as lapTimer in machine-speed.ts, which is not imported here: it times a workload on load):
// load from another job stretches the wall time, a collector or compiler thread stretches the CPU time, and a read that does more work stretches both.
const lap = (): (() => number) => {
  const w = performance.now();
  const c = process.cpuUsage();
  return () => {
    const d = process.cpuUsage(c);
    return Math.min(performance.now() - w, (d.user + d.system) / 1000);
  };
};
const key = (src: string) => IC.dangerousStringUse(src) || IC.processHazard(src);
const stat = (src: string) => IC.provablyStatic(src);
const fastest = (f: () => unknown) => {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = lap();
    f();
    best = Math.min(best, t());
  }
  return best;
};
const once = (src: string) => {
  const time = (f: () => unknown) => {
    const t0 = lap();
    f();
    return t0();
  };
  return { key: time(() => key(src)), stat: time(() => stat(src)) };
};
const both = (src: string) => ({ key: fastest(() => key(src)), stat: fastest(() => stat(src)) });
const time = (f: () => unknown) => {
  const t = lap();
  f();
  return t();
};
/**
 * Both sizes timed back to back in turns (small, large, small, large, ...) and the best of each kept, so a stretch of load on the machine falls on
 * both and not on one of them. At least `min` turns; past that, more turns (up to `max`, within `budgetMs`) are taken only while the ratio of the
 * two bests is above `calm`: a quiet machine stops at `min`, a loaded one gets more chances for each side to see one undisturbed run. The best of each
 * side never drops below its true cost, so a read that really is quadratic keeps a ratio near 4 however many turns are taken.
 */
export const bestInTurns = (small: () => unknown, large: () => unknown, o = { min: 5, max: 15, budgetMs: SHAPE_BUDGET_MS, calm: 2.6 }) => {
  const best = { small: Infinity, large: Infinity, turns: 0 };
  const t0 = performance.now();
  for (let i = 1; i <= o.max; i++) {
    best.turns = i;
    best.small = Math.min(best.small, time(small));
    best.large = Math.min(best.large, time(large));
    if (i >= o.min && (best.large / best.small <= o.calm || performance.now() - t0 > o.budgetMs)) break;
  }
  return best;
};
/** The most time a sized shape may spend taking extra turns, the key read and the stat read together (the first turns up to `min` are always taken). */
export const SHAPE_BUDGET_MS = 20_000;
export const bothInTurns = (small: string, large: string, budgetMs = SHAPE_BUDGET_MS) => {
  const t0 = performance.now();
  const k = bestInTurns(() => key(small), () => key(large), { min: 5, max: 15, budgetMs, calm: 2.6 });
  const s = bestInTurns(() => stat(small), () => stat(large), { min: 5, max: 15, budgetMs: Math.max(0, budgetMs - (performance.now() - t0)), calm: 2.6 });
  return { small: { key: k.small, stat: s.small }, large: { key: k.large, stat: s.large }, turns: { key: k.turns, stat: s.turns } };
};

/** How many fresh probes (each its own process) a timing row may take before it is red. */
export const SETTLE_ATTEMPTS = 3;
/**
 * A timing row's verdict from up to `attempts` independent runs: it passes when one run meets the bound, and is red only when every run misses it. A stall of the runner
 * (a shared CI machine paused the process for a while, or a collector ran during the large side) stretches one run but not the next, while a read that really is
 * quadratic keeps a ratio near 4 in every run (each run keeps the best of its turns, which never drops below the true cost), so it is red however many runs are taken.
 * The first run that meets the bound ends it: a quiet machine takes one.
 */
export const settle = <T>(run: () => T, meets: (r: T) => boolean, attempts = SETTLE_ATTEMPTS): { meets: boolean; last: T; runs: number } => {
  let last = run();
  let runs = 1;
  while (!meets(last) && runs < attempts) {
    last = run();
    runs++;
  }
  return { meets: meets(last), last, runs };
};

if (import.meta.main) {
  const build = SHAPES.find(([name]) => name === process.argv[2])?.[1];
  if (!build) throw new Error(`no shape ${process.argv[2]}`);
  if (process.argv[2]!.startsWith("60,000")) {
    const src = build(0);
    console.log(JSON.stringify({ src: both(src), plain: both("a[0];".repeat(Math.ceil(src.length / 5))) }));
  } else {
    // Two sizes, both past the step that some shapes have between 131,072 and 262,144 characters; the two template runs that are the slowest
    // shapes also get 5 MB (one run each).
    const big = process.argv[2]!.startsWith("a run of $") && !process.argv[2]!.includes("holes");
    const large = build(524_288);
    console.log(JSON.stringify({ ...bothInTurns(build(262_144), large), ...(big ? { mb5: once(build(5_242_880)) } : {}) }));
  }
}
