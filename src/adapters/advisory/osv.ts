// OSV advisory feed: one querybatch for the inventory, then one GET per
// distinct vuln id for severity and fixed versions. A result with more pages is
// followed. Any HTTP error, and a result whose pages do not end, throws: a failed
// or partial lookup must never read as "no advisories".

import { fetchIdle } from "../http.ts";

export interface PackageRef {
  ecosystem: string; // OSV ecosystem name: npm, PyPI, Go, crates.io, SwiftURL
  name: string;
  version: string;
}

export interface Advisory {
  pkg: PackageRef;
  id: string;
  summary: string;
  severity: string; // critical | high | moderate | low | unknown
  fixed: string[];
  published?: string;
  // Known malicious package (an OpenSSF MAL- entry, by id or alias), not a vulnerability.
  malicious: boolean;
}

export interface AdvisoryFeed {
  query(pkgs: PackageRef[]): Promise<Advisory[]>;
}

interface OsvVuln {
  id: string;
  summary?: string;
  aliases?: string[];
  published?: string;
  database_specific?: { severity?: string };
  affected?: { package?: { ecosystem?: string; name?: string }; ranges?: { events?: { fixed?: string }[] }[] }[];
}

// Entries for malware that carry no MAL- alias (older PYSEC, some GHSA). Narrow on
// purpose: "malicious input" or "maliciously crafted" describes a vulnerability.
const MALWARE_WORDING = /\bmalware\b|\b(contain(s|ed)?|embedded|with) malicious (code|software|crypto)|crypto ?miner|backdoor/i;

const BATCH = 1000;
/** The most querybatch requests made for one batch, its pages included. */
const MAX_PAGES = 20;

export function osvFeed(deps: { fetch?: typeof fetch; base?: string; timeoutMs?: number } = {}): AdvisoryFeed {
  const f = deps.fetch ?? fetch;
  const base = deps.base ?? "https://api.osv.dev/v1";
  const details = new Map<string, Promise<OsvVuln>>();
  const detail = (id: string) => {
    let p = details.get(id);
    if (!p) {
      const url = `${base}/vulns/${encodeURIComponent(id)}`;
      p = (async () => {
        const r = await fetchIdle(f, url, {}, deps.timeoutMs);
        if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new Error(`osv ${r.status} for vuln ${id}`); }
        return (await r.json()) as OsvVuln;
      })();
      details.set(id, p);
      // A failed lookup is not kept: one timeout or error must not fail this id for the rest of the sweep.
      const mine = p;
      mine.catch(() => { if (details.get(id) === mine) details.delete(id); });
    }
    return p;
  };

  // The vuln ids of each package in one batch. Only the queries that came with a page token are asked again.
  const batchIds = async (chunk: PackageRef[]): Promise<Set<string>[]> => {
    const ids = chunk.map(() => new Set<string>());
    let pending: { j: number; token?: string }[] = chunk.map((_, j) => ({ j }));
    for (let page = 0; pending.length; page++) {
      const first = chunk[pending[0]!.j]!;
      if (page === MAX_PAGES) throw new Error(`osv querybatch: more pages of advisories for ${first.name}@${first.version} than the ${MAX_PAGES} read`);
      const r = await fetchIdle(f, `${base}/querybatch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          queries: pending.map(({ j, token }) => ({ package: { ecosystem: chunk[j]!.ecosystem, name: chunk[j]!.name }, version: chunk[j]!.version, ...(token ? { page_token: token } : {}) })),
        }),
      }, deps.timeoutMs);
      if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new Error(`osv ${r.status} for querybatch`); }
      const body = (await r.json()) as { results?: { vulns?: { id: string }[]; next_page_token?: string }[] };
      const results = body.results ?? [];
      if (results.length !== pending.length) throw new Error(`osv querybatch returned ${results.length} results for ${pending.length} queries`);
      const next: typeof pending = [];
      for (const [k, { j }] of pending.entries()) {
        for (const { id } of results[k]!.vulns ?? []) ids[j]!.add(id);
        if (results[k]!.next_page_token) next.push({ j, token: results[k]!.next_page_token });
      }
      pending = next;
    }
    return ids;
  };

  return {
    async query(pkgs) {
      const out: Advisory[] = [];
      for (let i = 0; i < pkgs.length; i += BATCH) {
        const chunk = pkgs.slice(i, i + BATCH);
        const ids = await batchIds(chunk);
        for (let j = 0; j < chunk.length; j++) {
          const pkg = chunk[j]!;
          for (const id of ids[j]!) {
            const v = await detail(id);
            const fixed = new Set<string>();
            for (const a of v.affected ?? []) {
              if (a.package?.name !== pkg.name || a.package?.ecosystem !== pkg.ecosystem) continue;
              for (const rg of a.ranges ?? []) for (const e of rg.events ?? []) if (e.fixed) fixed.add(e.fixed);
            }
            out.push({
              pkg,
              id: v.id,
              summary: v.summary ?? "",
              severity: (v.database_specific?.severity ?? "unknown").toLowerCase(),
              fixed: [...fixed],
              malicious: [v.id, ...(v.aliases ?? [])].some((x) => x.startsWith("MAL-")) || MALWARE_WORDING.test(v.summary ?? ""),
              ...(v.published ? { published: v.published } : {}),
            });
          }
        }
      }
      return out;
    },
  };
}
