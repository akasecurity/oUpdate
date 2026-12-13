// An auto-updating cask whose app's bundle short version carries a dotted prefix ahead of the cask version (a Chromium
// browser's "158.1.100.62" for the cask's "1.100.62.0"). Brew compares the two whole strings when their part counts match,
// reads the prefix as a newer version, so `brew outdated --greedy-auto-updates` never lists the cask and `brew upgrade`
// refuses it ("no newer app version was detected"). This reads brew's own JSON (`brew info --installed --cask --json=v2`:
// bundle_short_version, version, auto_updates, outdated) and compares again with the prefix dropped: report only, since brew
// will not upgrade it. Only a bundle version that sorts above the cask version is looked at, and only when it starts with one
// Chromium-style major (100 or more) ahead of a cask version of at least three parts whose first part is below 100, followed
// by that first part, so an ordinary newer or older version is never read as prefixed.

export interface PrefixedCask {
  /** The cask token. */
  name: string;
  /** The app's bundle short version as brew read it. */
  bundle: string;
  /** The cask version, whole (with any ",build"). */
  version: string;
}

const PLAIN = /^\d+(?:\.\d+)*$/;

/** The marker the freshness record's `from` carries for a prefixed cask: it is the app's bundle version, not the installed cask version. */
export const BUNDLE_MARK = "bundle ";

/** Numeric order of two dotted versions; a missing part is 0, so "1.2" equals "1.2.0". */
function order(a: string, b: string): -1 | 0 | 1 {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The bundle version against the cask version with a leading dotted prefix dropped: -1 behind, 0 at it, 1 ahead; undefined
 * when the bundle version carries no such prefix (brew's own answer stands).
 */
export function prefixedCompare(bundle: string, caskVersion: string): -1 | 0 | 1 | undefined {
  const short = caskVersion.split(",")[0]!;
  if (!PLAIN.test(bundle) || !PLAIN.test(short) || order(bundle, short) <= 0) return undefined;
  const parts = bundle.split(".");
  const want = short.split(".");
  // The prefix is one Chromium-style major (100 or more) ahead of a cask version whose own first part is below 100, and what
  // follows it starts with that first part. One matching part alone is no signal: an app a major ahead of a lagging cask
  // ("2.1.5.2" against "1.5.3.0") is not prefixed. A cask version of fewer than three parts (counted before trailing zeros
  // are dropped) is too short to tell.
  // What follows the prefix must be as long as the cask version with its trailing zeros dropped ("158.1" against "1.101.63.0" is
  // not a prefixed bundle), and the prefix is a major of three digits (a year such as "2024" is not one).
  let need = want.length;
  while (need > 1 && Number(want[need - 1]) === 0) need--;
  if (want.length < 3 || parts.length - 1 < need || Number(parts[0]) < 100 || Number(parts[0]) >= 1000 || Number(want[0]) >= 100 || Number(parts[1]) !== Number(want[0])) return undefined;
  return order(parts.slice(1).join("."), short);
}

/** The app's bundle version is at the cask version: with the prefix dropped, or with none (a vendor that drops it). */
export function atCaskVersion(bundle: string, caskVersion: string): boolean {
  const short = caskVersion.split(",")[0]!;
  return prefixedCompare(bundle, caskVersion) === 0 || (PLAIN.test(bundle) && PLAIN.test(short) && order(bundle, short) === 0);
}

/** The installed auto-updating casks brew calls current whose prefixed bundle version is behind, or at, the cask version; undefined when the text is not brew's info JSON. */
export function prefixedCasks(text: string): { behind: PrefixedCask[]; current: PrefixedCask[] } | undefined {
  let casks: unknown;
  try {
    casks = (JSON.parse(text) as { casks?: unknown }).casks;
  } catch {
    return undefined;
  }
  if (!Array.isArray(casks)) return undefined;
  const out = { behind: [] as PrefixedCask[], current: [] as PrefixedCask[] };
  for (const c of casks as Record<string, unknown>[]) {
    if (!c || c.auto_updates !== true || c.outdated !== false) continue;
    const { token, version, bundle_short_version: bundle } = c;
    if (typeof token !== "string" || typeof version !== "string" || typeof bundle !== "string") continue;
    const o = prefixedCompare(bundle, version);
    if (o === -1) out.behind.push({ name: token, bundle, version });
    else if (o === 0) out.current.push({ name: token, bundle, version });
  }
  return out;
}
