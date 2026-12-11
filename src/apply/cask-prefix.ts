// An auto-updating cask whose app's bundle short version carries a dotted prefix ahead of the cask version (a Chromium
// browser's "158.1.100.62" for the cask's "1.100.62.0"). Brew compares the two whole strings when their part counts match,
// reads the prefix as a newer version, so `brew outdated --greedy-auto-updates` never lists the cask and `brew upgrade`
// refuses it ("no newer app version was detected"). This reads brew's own JSON (`brew info --installed --cask --json=v2`:
// bundle_short_version, version, auto_updates, outdated) and compares again with the prefix dropped: report only, since brew
// will not upgrade it. Only a bundle version that sorts above the cask version and has more parts than it (trailing zeros
// dropped, at least three) is looked at, and only when what follows the extra leading parts starts with the cask version's
// first part and the bundle's own first part differs from it, so an ordinary newer or older version is never read as prefixed.

export interface PrefixedCask {
  /** The cask token. */
  name: string;
  /** The app's bundle short version as brew read it. */
  bundle: string;
  /** The cask version, whole (with any ",build"). */
  version: string;
}

const PLAIN = /^\d+(?:\.\d+)*$/;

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
  const want = short.replace(/(?:\.0)+$/, "").split(".");
  // The prefix is what the bundle has beyond the cask version's own parts (trailing zeros dropped). A cask version of fewer
  // than three parts is too short to tell a prefix from an app that moved to a new major ("3.2.1" against "2.9").
  const k = parts.length - want.length;
  // A bundle that starts with the cask's own first part is the same scheme, just newer ("1.1.0.0" against "1.0.5.0"), not a prefix.
  if (want.length < 3 || k < 1 || parts[k] !== want[0] || Number(parts[0]) === Number(want[0])) return undefined;
  return order(parts.slice(k).join("."), short);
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
