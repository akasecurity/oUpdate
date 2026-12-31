// What the page says, worked out from the status JSON (version 1). No DOM: render.js draws the result.

/** The bars cover four weeks. */
export const SPAN_DAYS = 28;
/** Segments of the model bar per group before the rest becomes one. */
const BAR_MAX = 6;
const WORDS = ["None", "One", "Two", "Three", "Four", "Five"];
const word = (n) => WORDS[n] ?? String(n);
const sum = (list) => list.reduce((a, b) => a + b, 0);
const tail = (path) => path.split("/").filter(Boolean).pop() ?? path;

/** Decimal units, as macOS shows them. */
export function size(bytes) {
  if (bytes === null || bytes === undefined) return "size not known";
  if (bytes < 1e9) return `${Math.round(bytes / 1e6)} MB`;
  return `${bytes < 1e10 ? Number((bytes / 1e9).toFixed(1)) : Math.round(bytes / 1e9)} GB`;
}

/** Free space is rounded down: never more than there is. */
const freeGb = (bytes) => (bytes < 1e10 ? Math.floor(bytes / 1e8) / 10 : Math.floor(bytes / 1e9));

const clock = (d) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const day = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
/** The time, with the date when it is not today's. */
function when(iso, now) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "a time that is not known";
  return d.toDateString() === now.toDateString() ? clock(d) : `${day(d)}, ${clock(d)}`;
}

function versions(from, to) {
  if (from && to) return `${from} to ${to}`;
  if (to) return `to ${to}`;
  return from ? `from ${from}, new version not known` : "version not known";
}

function software(s, now) {
  const failedNames = new Set(s.lastRun?.failed ?? []);
  const rows = (s.behind ?? []).map((b) => ({
    name: b.name,
    versions: versions(b.from, b.to),
    days: b.days,
    checked: b.checked,
    failed: failedNames.has(b.name),
    width: (Math.min(Math.max(b.days, 0), SPAN_DAYS) / SPAN_DAYS) * 100,
  }));
  const more = s.left?.behind ?? 0;
  const count = rows.length + more;
  const allFailed = rows.length > 0 && more === 0 && rows.every((r) => r.failed);
  let headline;
  if (s.behind === null) headline = "What is behind is not known";
  else if (allFailed) headline = `${word(count)} could not update`;
  else if (count > 0) headline = `${word(count)} ${count === 1 ? "is" : "are"} behind`;
  else if (s.held.length || s.left?.held || s.failed.length || s.left?.failed || !s.lastRun?.ok) headline = "Nothing is listed as behind";
  else headline = "Everything is up to date";

  const lines = [];
  if (s.now === "running") lines.push("A run is under way. What is shown is from before it.");
  lines.push(s.disk ? `${freeGb(s.disk.freeBytes)} of ${Math.round(s.disk.totalBytes / 1e9)} GB of the disk are free.` : "Free disk space is not known.");
  if (s.disk && s.models.entries.some((e) => isUnclaimed(e) && e.bytes > 0)) lines.push("Model copies below can make room.");
  if (s.nextRun) lines.push(`Next run: ${when(s.nextRun, now)}.`);
  return { headline, lines, rows, more: more ? `${more} more behind are not listed. The list is not complete.` : null };
}

function held(s) {
  const cards = s.held.map((h) => ({
    title: `${h.name} ${versions(h.from, h.to)}`,
    why: h.reason?.text ?? null,
    findings: h.findings,
    undo: h.undo === "yes" ? "Yes" : h.undo === "no" ? "No" : "Not known",
    locked: h.canAllow === false,
  }));
  const more = s.left?.held ?? 0;
  return { cards, more: more ? `${more} more held are not listed. The list is not complete.` : null };
}

/** Claimed by anyone wins; "nobody claims" needs unclaimed to be exactly true. */
const isUnclaimed = (e) => e.claims.length === 0 && e.unclaimed === true;
const kindOf = (e) => (e.claims.length ? "claimed" : isUnclaimed(e) ? "unclaimed" : "unknown");

const claimText = (c) => `${c.by}: ${c.why}${c.until ? `, until ${c.until}` : ""}`;

function entryRow(e) {
  const repo = e.source?.repo;
  // Part of a split folder: the repo alone would name several entries alike.
  const name = repo ? (e.files ? `${repo}: ${tail(e.id)}` : repo) : tail(e.id);
  const commit = e.source?.commit;
  return { kind: kindOf(e), name, bytes: e.bytes, size: size(e.bytes), path: commit ? `${e.id} (commit ${commit.slice(0, 7)})` : e.id, claims: e.claims.map(claimText) };
}

function models(s) {
  const m = s.models;
  const rows = m.entries.map(entryRow);
  const of = (kind) => rows.filter((r) => r.kind === kind);
  const [unclaimed, claimed, unknown] = [of("unclaimed"), of("claimed"), of("unknown")];
  if (m.state === "not-configured") return { title: "No model folders are set up", notes: [], bar: [], total: null, groups: [] };

  const notes = [];
  const badRoots = m.roots.filter((r) => r.state === "unreadable");
  const badSources = m.claimSources.some((c) => c.state !== "read");
  const incomplete = m.left > 0 || m.state !== "listed" || badRoots.length > 0;
  if (m.left > 0) notes.push(`${m.left} more are not listed. The list is not complete.`);
  else if (incomplete) notes.push("The list is not complete: not everything could be read.");
  for (const r of badRoots) notes.push(`Could not read ${r.path}`);
  if (badSources) notes.push("One of the lists of what is in use could not be read.");
  else if (m.claimSources.length === 0) notes.push("No list of what is in use is set up.");
  if (unknown.length) notes.push("Where it says not known, oUpdate cannot tell whether a copy is in use.");

  const bytes = (list) => sum(list.map((r) => r.bytes ?? 0));
  const atLeast = (list, partial) => (partial || list.some((r) => r.bytes === null) ? "At least " : "");
  let title;
  if (unclaimed.length) title = `${atLeast(unclaimed, incomplete || unknown.length > 0)}${size(bytes(unclaimed))} of model copies that nobody claims`;
  else if (unknown.length || incomplete || badSources) title = "Not known which model copies are in use";
  else title = rows.length ? "Every model copy is claimed" : "No model copies";

  const bar = [unclaimed, unknown, claimed].flatMap((list) => {
    const sized = list.filter((r) => r.bytes > 0);
    const rest = sized.slice(BAR_MAX);
    const shown = sized.slice(0, BAR_MAX).map((r) => ({ kind: r.kind, bytes: r.bytes, label: r.name }));
    return rest.length ? [...shown, { kind: rest[0].kind, bytes: bytes(rest), label: `${rest.length} more` }] : shown;
  });
  const groups = [
    { kind: "unclaimed", title: "Nobody claims", rows: unclaimed },
    { kind: "unknown", title: "Not known", rows: unknown },
    { kind: "claimed", title: "Claimed", rows: claimed },
  ].filter((g) => g.rows.length);
  return { title, notes, bar, total: rows.length ? `${atLeast(rows, incomplete)}${size(bytes(rows))} of copies` : null, groups };
}

function lastRun(s, now) {
  const run = s.lastRun;
  if (!run) return { title: "Last night", times: null, headline: "No run has finished yet", notes: [], failed: [], updated: [], more: null };
  const ended = new Date(run.ended);
  // An older run is not "last night".
  const recent = now - ended < 24 * 3600 * 1000;
  const times = recent ? `${clock(new Date(run.started))} to ${clock(ended)}` : `${when(run.started, now)} to ${when(run.ended, now)}`;
  const failed = s.failed.map((f) => ({ name: f.name, text: f.text ?? "Why it failed is not recorded" }));
  const nFailed = failed.length + (s.left?.failed ?? 0);
  const nUpdated = run.upgraded.length + (s.left?.upgraded ?? 0);
  const notes = run.ok ? [] : [`The run did not end well (exit code ${run.rc}).`];
  const headline = nFailed ? `${nFailed} failed, ${nUpdated} updated` : nUpdated ? `${nUpdated} updated` : "Nothing was updated";
  const cut = [s.left?.failed ? `${s.left.failed} more failed` : "", s.left?.upgraded ? `${s.left.upgraded} more updated` : ""].filter(Boolean).join(" and ");
  return { title: recent ? "Last night" : "Last run", times, headline, notes, failed, updated: run.upgraded, more: cut ? `${cut} are not listed.` : null };
}

/** The page's content; null for anything that is not a version 1 status. */
export function view(s, now) {
  if (s?.format !== "oupdate.status" || s.version !== 1) return null;
  return { computer: s.computer, readAt: `Read at ${when(s.generatedAt, now)}`, software: software(s, now), held: held(s), models: models(s), last: lastRun(s, now) };
}
