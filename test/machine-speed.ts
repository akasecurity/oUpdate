// How much slower this machine is than the one the millisecond bounds of the install-closure rows were set on. A bound that is a fixed number of milliseconds
// passes on a fast machine and fails on a slow runner with nothing wrong in the scan; `scaled(ms)` stretches it by a fixed reference workload that reads no code
// of the package (so a cost regression in the scan cannot stretch its own bound).
// The workload is timed once, when this module is first loaded (before any row of a test file times anything, so load during a row cannot raise that row's
// bound), as the fastest of seven runs, and the factor is capped: a bound a regression could slip past because the factor grew is worse than a flaky row.
// Only bounds of 1000 ms or less are scaled; a looser bound is left as it is (it already holds a slow runner, and a stretched one would lose its catch).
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
