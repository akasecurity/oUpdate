// The verdict of a timing row from up to a few independent runs (shared by the probe rows and the other timing rows of the suite).

/** How many independent runs a timing row may take before it is red. */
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

