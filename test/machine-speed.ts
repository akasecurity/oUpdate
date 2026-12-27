// How much slower this machine is than the one the millisecond bounds of the install-closure rows were set on. A bound that is a fixed number of milliseconds
// passes on a fast machine and fails on a slow runner with nothing wrong in the scan; `scaled(ms)` stretches it by a fixed reference workload that reads no code
// of the package (so a cost regression in the scan cannot stretch its own bound).
// The workload is timed once, when this module is first loaded (before any row of a test file times anything, so load during a row cannot raise that row's
// bound), as the fastest of seven runs, and the factor is capped: a bound a regression could slip past because the factor grew is worse than a flaky row.
// Only bounds of 1000 ms or less are scaled; a looser bound is left as it is (it already holds a slow runner, and a stretched one would lose its catch).
import { isLink, markLink } from "../src/prepass.ts";
const REFERENCE_MS = 21; // the workload below on the machine the bounds were set on (an arm64 development Mac); the CI runners took 1.8 to 2.4 times as long
const CAP = 3;
const workload = (): number => {
  const t0 = performance.now();
  let s = "";
  for (let i = 0; i < 40000; i++) s += `const a${i} = require("x${i % 97}");\n`;
  let n = 0;
  for (const line of s.split("\n")) if (/^const a\d+ = require\("x\d+"\);$/.test(line)) n += line.length;
  const arr = Array.from({ length: 200000 }, (_, i) => (i * 2654435761) % 1000003);
  arr.sort((a, b) => a - b);
  if (n < 0 || arr[0]! < 0) throw new Error("unreachable");
  return performance.now() - t0;
};
const factor = Math.min(CAP, Math.max(1, Math.min(...Array.from({ length: 7 }, workload)) / REFERENCE_MS));
/** A millisecond bound of at most 1000, stretched for a slower machine (by at most 3 times). */
export const scaled = (ms: number): number => ms * factor;

/** CPU milliseconds this process has used (user plus system). Background threads (the collector, the compiler) add to it, so it can read above the wall time. */
export const cpuNow = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};
/**
 * Starts a stopwatch for a read; calling the result gives the milliseconds since, as the smaller of the wall time and the CPU time. Load from another job
 * stretches the wall time (the process waits for a core) but not the CPU time; the collector's and compiler's threads stretch the CPU time but not the wall
 * time. A read that truly does more work is slower on both, so a bound on this reading keeps its catch and drops each clock's noise.
 * A wait (a sleep, a timer, I/O) is invisible to it: the CPU time stays near zero while the wall time runs (500 ms of sleep reads about 0.4 ms), so a row
 * that must catch a regression that waits cannot use it (the FIFO row of the cruft test keeps the wall clock for that). The async rows that use it run
 * against fakes that resolve at once, so a regression there is work, not a wait.
 */
export const lapTimer = (): (() => number) => {
  const w = performance.now();
  const c = cpuNow();
  return () => Math.min(performance.now() - w, cpuNow() - c);
};

/** The per-row timeout of a row whose bound is a few seconds: the gate runs the shards without --timeout, so bun's 5 s default would end such a row on its own clock. */
export const ROW_TIMEOUT_MS = 60_000;

/**
 * The row timeout of a row that reads a megabytes-long text and takes 5 to 18 s on an idle host (the "linear in its size" rows). It is a guard against a hang
 * and nothing else: the row's own bound (a slope or a ratio on lapTimer) is what catches a slow scan. On a busy host these
 * rows took 11 to 15 times their idle time, so 60 s ended passing rows on bun's wall clock; 300 s is 17 times the slowest idle row and still ends a real hang.
 * A slope or a ratio catches growth, not a constant factor: a scan that got slower by the same factor on one loaders shape keeps its slope, and only this guard
 * (at 37 times the idle time of an 8 s row, 17 times that of an 18 s row) would end it. Not for a row with its own larger timeout, and not a way to raise a bound.
 */
export const HANG_GUARD_MS = 300_000;

/**
 * How many times longer a read of the large input takes than a read of the small one, with no retry. The small and the large run in turns (`rounds` of
 * each), each timed with lapTimer, and the fastest of each size is kept: load from another job only adds time to a run, and a load that lasts hits both
 * sizes, since they take turns. floorMs keeps a small time near the clock's resolution from inflating the ratio. A linear read gives about large/small,
 * a quadratic one its square.
 */
export const growth = (run: (n: number) => void, small: number, large: number, o: { rounds?: number; floorMs?: number } = {}): number => {
  run(small);
  let s = Infinity;
  let l = Infinity;
  for (let i = 0; i < (o.rounds ?? 5); i++) {
    let lap = lapTimer();
    run(small);
    s = Math.min(s, lap());
    lap = lapTimer();
    run(large);
    l = Math.min(l, lap());
  }
  return l / Math.max(s, o.floorMs ?? 1);
};

/**
 * The input of read number `k` (0 is the warm-up read): every text of 4096 characters or more, wherever it lies in the input (a string, an array or tuple, the
 * values of a plain object, a Map), gets `k` spaces at its end, so each read gets texts the read has never seen. The same goes for bytes (a Uint8Array, such as
 * a FileMap value): a copy of 4096 bytes or more gets `k` space bytes at its end, and a shorter one, or a link target, is copied as it is (with its link mark). A cache keyed on the text (the bracket index
 * and its memo in install-closure.ts) or on the byte object (parsedCache, blobDefsCache in review.ts, importsParsed in install-closure.ts) is then empty for every read.
 * Shown with a quadratic walk in bracketIndex: the process "round 28k" row and the fold "plain bindings" row, both FileMap inputs, are red only with the bytes padded
 * (see the commit message); no mutant has been shown for the other caches named here. Any other value (a number, a function, a class instance) stays as it is, and so does what such a value holds (the strings a fake file system answers from a closure), and so does a short string (a version,
 * a name). A reader that must not see trailing spaces in its bytes is not given the padded copy: this helper is for inputs a reader takes with trailing spaces. The padded text is flattened
 * here, before the clock starts.
 */
export const freshInput = <T>(t: T, k: number): T => {
  if (typeof t === "string") {
    if (t.length < 4096) return t;
    const p = t + " ".repeat(k);
    p.charCodeAt(p.length - 1);
    return p as T;
  }
  if (t instanceof Uint8Array) {
    // A link mark (prepass.ts) is kept on the bytes, so a copy takes it; the target of a link is never padded.
    const link = isLink(t);
    const p = new Uint8Array(t.length < 4096 || link ? t.length : t.length + k).fill(32);
    p.set(t);
    return (link ? markLink(p) : p) as T;
  }
  if (Array.isArray(t)) return t.map((x) => freshInput(x, k)) as T;
  if (t instanceof Map) return new Map([...t].map(([key, v]) => [key, freshInput(v, k)])) as T;
  if (t !== null && typeof t === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(t))) {
    return Object.fromEntries(Object.entries(t).map(([key, v]) => [key, freshInput(v, k)])) as T;
  }
  return t;
};

/**
 * The growth of a read on inputs that are already built: the CPU time (lapTimer) of the best of `rounds` reads of `large` over that of `small`, after one
 * read of `small` to warm up. The two sizes take turns, so a load that lasts hits both, and a load that comes and goes only adds time to a read, which the
 * best of the rounds drops. floorMs keeps a small time near the clock's grain from inflating the ratio. With the input `factor` times larger, a linear read
 * gives about `factor` and a quadratic one `factor` squared: the limit is `linearLimit(factor)`, between the two. Choose `small` so that its read takes at
 * least tens of milliseconds on an idle host: the ratio then rests on work, and no host's speed or load enters it. Every read gets a new copy of its input (freshInput:
 * the same text with a different number of spaces at its end), so no read finds the cache an earlier one filled for that text (strings and bytes).
 * A ratio at or over `confirm` is measured again, up to twice, and the least of the measurements is returned. It defaults to linearLimit(4), the limit of a read of 4 times
 * the input; a caller that judges by a lower limit gives its own.
 */
export const growthOn = <T>(read: (t: T) => unknown, small: T, large: T, o: { rounds?: number; floorMs?: number; confirm?: number } = {}): number => {
  let k = 0;
  const measure = (): number => {
    read(freshInput(small, k++));
    let s = Infinity;
    let l = Infinity;
    for (let i = 0; i < (o.rounds ?? 5); i++) {
      const a = freshInput(small, k++);
      let lap = lapTimer();
      read(a);
      s = Math.min(s, lap());
      const b = freshInput(large, k++);
      lap = lapTimer();
      read(b);
      l = Math.min(l, lap());
    }
    return l / Math.max(s, o.floorMs ?? 5);
  };
  // confirm: the limit the caller judges by (default: linearLimit(4)). A ratio at or over it is measured up to twice more and the least is kept: a stall that hits one measurement (a
  // collection, a neighbor's burst) does not repeat in the next one, and a quadratic read is over the limit in every one.
  let g = measure();
  const confirm = o.confirm ?? linearLimit(4);
  for (let r = 0; r < 2 && g >= confirm; r++) g = Math.min(g, measure());
  return g;
};
/** The ratio a read may show when its input is `factor` times larger: the geometric mean of a linear read (`factor`) and a quadratic one (`factor` squared). */
export const linearLimit = (factor: number): number => factor ** 1.5;

/**
 * growthOn for a read that is async (against fakes that resolve at once, so its time is work and not a wait). `cost` replaces lapTimer as the measure when
 * the work is done in another process: it is called after each read and gives that read's CPU milliseconds (a child process's CPU time is invisible to
 * lapTimer). A child has a start-up cost that both sizes pay, so choose sizes whose large read is far above it.
 */
export const growthOnAsync = async <T>(read: (t: T) => Promise<unknown>, small: T, large: T, o: { rounds?: number; floorMs?: number; cost?: () => number } = {}): Promise<number> => {
  const lapOf = async (t: T): Promise<number> => {
    const lap = lapTimer();
    await read(t);
    return o.cost ? o.cost() : lap();
  };
  let k = 0;
  await lapOf(freshInput(small, k++));
  let s = Infinity;
  let l = Infinity;
  for (let i = 0; i < (o.rounds ?? 5); i++) {
    s = Math.min(s, await lapOf(freshInput(small, k++)));
    l = Math.min(l, await lapOf(freshInput(large, k++)));
  }
  return l / Math.max(s, o.floorMs ?? 5);
};
