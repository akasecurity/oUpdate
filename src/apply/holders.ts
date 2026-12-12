// A process mapping a file under a Homebrew keg, read from lsof output. Its own module so kegs.ts and
// owner-waiter.ts (which kegs.ts imports) both use it without importing each other.

export interface Holder {
  pid: string;
  pkg: string;
  keg: string;
}

/** Every distinct (pid, package, keg dir) mapping a file under <cellar>/<pkg>/<keg>/… in lsof output. */
export function kegHolders(lsofOut: string, cellar: string): Holder[] {
  const c = `${cellar}/`;
  const seen = new Set<string>();
  const out: Holder[] = [];
  for (const line of lsofOut.split("\n")) {
    const f = line.trim().split(/\s+/);
    const name = f.at(-1) ?? "";
    if (!name.startsWith(c)) continue;
    const [pkg, keg, ...rest] = name.slice(c.length).split("/");
    if (!pkg || !keg || !rest.length) continue;
    const h = { pid: f[1] ?? "", pkg, keg: `${c}${pkg}/${keg}` };
    const k = `${h.pid}\t${h.pkg}\t${h.keg}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(h);
    }
  }
  // pids in numeric order (as strings 12345 sorts before 9876), then package and keg.
  const key = (h: Holder) => `${h.pkg}\t${h.keg}`;
  return out.sort((a, b) => Number(a.pid) - Number(b.pid) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/**
 * Why an lsof answer is not a complete scan (undefined: it is): exit 0, nothing on stderr, not cut off by a bound, the COMMAND header, at least one row
 * past it, every row with lsof's nine fields and a numeric pid, and the last line ended.
 */
export function lsofIncomplete(r: { rc: number; out: string; err: string; timedOut?: boolean; truncated?: true }): string | undefined {
  const rows = r.out.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("COMMAND"));
  const whole = (l: string) => { const f = l.trim().split(/\s+/); return f.length >= 9 && /^\d+$/.test(f[1]!); };
  return r.rc !== 0 ? "exited non-zero" : r.timedOut ? "timed out" : r.truncated ? "printed past its bound" : r.err.trim() ? "printed something on stderr" : !r.out.endsWith("\n") ? "printed a cut-off last line"
    : !r.out.split("\n").some((l) => l.startsWith("COMMAND")) ? "printed no COMMAND header" : !rows.length ? "listed no process" : !rows.every(whole) ? "printed a row that is not lsof's" : undefined;
}
