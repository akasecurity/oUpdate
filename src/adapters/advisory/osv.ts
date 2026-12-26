// OSV advisory feed: one querybatch for the inventory, then one GET per
// distinct vuln id for severity and fixed versions. Any HTTP error, and a result
// with more pages to come, throws: a failed or partial lookup must never read as
// "no advisories".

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

  return {
    async query(pkgs) {
      const out: Advisory[] = [];
      for (let i = 0; i < pkgs.length; i += BATCH) {
        const chunk = pkgs.slice(i, i + BATCH);
        const url = `${base}/querybatch`;
        const r = await fetchIdle(f, url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ queries: chunk.map((p) => ({ package: { ecosystem: p.ecosystem, name: p.name }, version: p.version })) }),
        }, deps.timeoutMs);
        if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new Error(`osv ${r.status} for querybatch`); }
        const body = (await r.json()) as { results?: { vulns?: { id: string }[]; next_page_token?: string }[] };
        const results = body.results ?? [];
        if (results.length !== chunk.length) throw new Error(`osv querybatch returned ${results.length} results for ${chunk.length} queries`);
        const partial = results.findIndex((x) => x.next_page_token);
        if (partial >= 0) throw new Error(`osv querybatch: more pages of advisories for ${chunk[partial]!.name}@${chunk[partial]!.version} than were read`);
        for (let j = 0; j < chunk.length; j++) {
          const pkg = chunk[j]!;
          for (const { id } of results[j]!.vulns ?? []) {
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
