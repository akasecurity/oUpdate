// The plugin inventory (OUP-481): what one host has installed from Claude Code and Codex plugin marketplaces, read from files only (nothing is written or run), and the drift
// between the saved reports of several hosts. One host's report is `host <name>` and then lines:
//   claude <profile> plugin <id> <version> <sha12|-> scope=<scope>
//   claude <profile> market <name> source=<github:owner/repo|git:<owner>|dir:<path>|other> own=<yes|no>
//   codex <dir> plugin <market>/<plugin> <version dirs, comma separated|->
//   codex <dir> catalog <sha12>
//   <claude|codex> <dir> unreadable <what>      (a file or folder missing or not the expected shape: never an empty inventory)
// `pluginDrift` reads those reports and lists only what differs, exiting non-zero when any report has an unreadable line or no host line, so a missing file cannot look like no drift.

import { parseInstalled, parseMarketplaces, sourceOwner } from "./extensions/claude.ts";

export interface InvFs {
  /** The text, or undefined when the file is missing or unreadable. */
  readFile(p: string): Promise<string | undefined>;
  /** The names in a folder; undefined when it is missing, not a folder or unreadable. */
  listDir(p: string): Promise<string[] | undefined>;
}
export interface InvOpts {
  host: string;
  claude: string[];
  codex: string[];
  /** GitHub owners whose github or git marketplaces are your own (the same test as the plugin lane's ownOwners). */
  ownOwners: string[];
}

const safeJson = (t: string): Record<string, any> | undefined => { try { const j = JSON.parse(t); return j && typeof j === "object" ? j : undefined; } catch { return undefined; } };
const isPlainObject = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
const sha12 = (s: string | undefined) => (s && /^[0-9a-f]{12,64}$/i.test(s.trim()) ? s.trim().slice(0, 12).toLowerCase() : "-");
/**
 * A value as one word of the report, and one-to-one (two values that differ never print the same): a backslash, any whitespace, format character (RLO, ZWSP, BOM), control
 * character, line separator, | and any lone surrogate is written \u{HEX}, so nothing can split a line or forge another and no two values collide; the empty value is \0
 * (a real backslash-zero prints \\0).
 */
const ESCAPE = /^[\\\s\p{Cf}\u0000-\u001f\u007f-\u009f\u2028\u2029|]$/u;
export const oneWord = (s: string): string => {
  if (!s) return "\\0";
  let out = "";
  for (const c of s) {
    const cp = c.codePointAt(0)!;
    out += c === "\\" ? "\\\\" : ESCAPE.test(c) || (cp >= 0xd800 && cp <= 0xdfff) ? `\\u{${cp.toString(16)}}` : c;
  }
  return out;
};

/** A marketplace's source as one word: github:<owner>/<repo>, git:<owner> (a github url; any other host is git:other), dir:<path>, or other. */
function sourceWord(src: unknown): string {
  const s = src && typeof src === "object" ? (src as Record<string, any>) : {};
  if (s.source === "github" && typeof s.repo === "string") return `github:${oneWord(s.repo)}`;
  if (s.source === "directory" && typeof s.path === "string") return `dir:${oneWord(s.path)}`;
  if (s.source === "git") return `git:${sourceOwner(src) ?? "other"}`;
  return "other";
}

async function claudeLines(fs: InvFs, profile: string, ownOwners: string[]): Promise<string[]> {
  const out: string[] = [];
  const at = `claude ${oneWord(profile)}`;
  const instText = (await fs.readFile(`${profile}/plugins/installed_plugins.json`)) ?? "";
  const inst = isPlainObject(safeJson(instText)?.plugins) ? parseInstalled(instText) : undefined;
  if (!inst) out.push(`${at} unreadable plugins/installed_plugins.json`);
  else {
    for (const p of inst) out.push(`${at} plugin ${oneWord(p.id)} ${oneWord(p.version)} ${sha12(p.commit)} scope=${oneWord(p.scope)}`);
    // Anything parseInstalled drops (an entry with no installPath or a non-string version, a value that is not a list, an element that is not an entry) must not look like a plugin the host lacks.
    const values = Object.values((JSON.parse(instText).plugins ?? {}) as Record<string, unknown>);
    const total = values.reduce<number>((n, l) => n + (Array.isArray(l) ? l.length : 1), 0);
    const badScope = values.flatMap((l) => (Array.isArray(l) ? l : [])).filter((e) => e && typeof e === "object" && (e as any).scope !== undefined && typeof (e as any).scope !== "string").length;
    if (total > inst.length || badScope) out.push(`${at} unreadable plugins/installed_plugins.json: ${total - inst.length + badScope} entries skipped`);
  }
  const text = await fs.readFile(`${profile}/plugins/known_marketplaces.json`);
  let raw: Record<string, any> | undefined;
  try {
    const j = text === undefined ? undefined : JSON.parse(text);
    raw = j && typeof j === "object" && !Array.isArray(j) ? j : undefined;
  } catch {
    raw = undefined;
  }
  if (!raw) out.push(`${at} unreadable plugins/known_marketplaces.json`);
  else {
    const markets = parseMarketplaces(text, ownOwners);
    const bad = Object.values(raw).filter((m) => !isPlainObject(m) || !isPlainObject(m.source)).length;
    if (bad) out.push(`${at} unreadable plugins/known_marketplaces.json: ${bad} entries skipped`);
    for (const name of Object.keys(raw).sort()) if (isPlainObject(raw[name]) && isPlainObject(raw[name].source)) out.push(`${at} market ${oneWord(name)} source=${sourceWord(raw[name].source)} own=${markets.get(name)?.own ? "yes" : "no"}`);
  }
  return out;
}

async function codexLines(fs: InvFs, dir: string): Promise<string[]> {
  const out: string[] = [];
  const at = `codex ${oneWord(dir)}`;
  const markets = await fs.listDir(`${dir}/plugins/cache`);
  if (!markets) out.push(`${at} unreadable plugins/cache`);
  else {
    for (const m of [...markets].filter((x) => !x.startsWith(".")).sort()) {
      const plugins = await fs.listDir(`${dir}/plugins/cache/${m}`);
      if (!plugins) out.push(`${at} unreadable plugins/cache/${oneWord(m)}`);
      for (const p of [...(plugins ?? [])].filter((x) => !x.startsWith(".")).sort()) {
        const versions = await fs.listDir(`${dir}/plugins/cache/${m}/${p}`);
        if (!versions) {
          out.push(`${at} unreadable plugins/cache/${oneWord(m)}/${oneWord(p)}`);
          continue;
        }
        // A dot name (an install marker file) is not a version.
        const vs: string[] = [];
        for (const v of versions) if (!v.startsWith(".") && (await fs.listDir(`${dir}/plugins/cache/${m}/${p}/${v}`))) vs.push(v);
        out.push(`${at} plugin ${oneWord(m)}/${oneWord(p)} ${vs.length ? [...vs].sort().map(oneWord).join(",") : "-"}`);
      }
    }
  }
  const cat = await fs.readFile(`${dir}/.tmp/plugins.sha`);
  if (cat === undefined || sha12(cat) === "-") out.push(`${at} unreadable .tmp/plugins.sha`);
  else out.push(`${at} catalog ${sha12(cat)}`);
  return out;
}

/** One host's report lines, the first being `host <name>` and the last `end <n>`, n the number of lines between. */
export async function inventoryLines(fs: InvFs, o: InvOpts): Promise<string[]> {
  const out = [`host ${oneWord(o.host)} kind=plugins`];
  for (const p of o.claude) out.push(...(await claudeLines(fs, p.replace(/\/+$/, ""), o.ownOwners)));
  for (const d of o.codex) out.push(...(await codexLines(fs, d.replace(/\/+$/, ""))));
  // The last line counts the lines between: a report cut short, or two joined, does not match it.
  out.push(`end ${out.length - 1}`);
  return out;
}

interface Parsed { host?: string; kind?: string; skillsRows?: boolean; pluginRows?: boolean; unreadable: string[]; rows: Map<string, string> }

function parseReport(text: string): Parsed {
  const r: Parsed = { unreadable: [], rows: new Map() };
  const labels = new Map<string, string>();
  const rowKeys = new Set<string>();
  const dirState = new Map<string, string>();
  let seen = 0;
  let end: number | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const w = line.split(/\s+/);
    if (w[0] === "host" && (w.length === 2 || (w.length === 3 && /^kind=(skills|plugins)$/.test(w[2]!)))) {
      if (r.host === undefined) {
        r.host = w[1];
        r.kind = w[2]?.slice(5);
      }
      else r.unreadable.push("a second host line (two reports in one file)");
      continue;
    }
    if (w[0] === "end" && w.length === 2 && /^\d+$/.test(w[1]!)) {
      if (end === undefined) end = Number(w[1]);
      else r.unreadable.push("a second end line (two reports in one file)");
      continue;
    }
    seen++;
    if (w[0] === "skills" && w[1] !== undefined && w[2] !== "unreadable") {
      // One row per folder and name, and one folder per label: a repeated or label-sharing row (a hand-edited or joined report) would merge into one and hide a difference.
      const label = folderLabel(w[1]!);
      if (labels.has(label) && labels.get(label) !== w[1]) r.unreadable.push(`two folders with the same label (${oneWord(label)})`);
      labels.set(label, w[1]!);
      const key = w[2] === "skill" || w[2] === "notskill" ? `${w[1]}/${w[3]}` : w[1]!;
      if (rowKeys.has(key)) r.unreadable.push(`a repeated row (${oneWord(line.slice(0, 40))})`);
      rowKeys.add(key);
      // One folder is empty, absent or has rows, never two of those.
      const state = w[2] === "skill" || w[2] === "notskill" ? "rows" : w[2]!;
      if (dirState.has(w[1]!) && dirState.get(w[1]!) !== state) r.unreadable.push(`a folder that is both ${dirState.get(w[1]!)} and ${state} (${oneWord(w[1]!.slice(0, 40))})`);
      dirState.set(w[1]!, state);
    }
    if (w[0] === "skills") r.skillsRows = true;
    else if (w[0] === "claude" || w[0] === "codex") r.pluginRows = true;
    if (w[0] === "skills" && (w[2] === "skill" || w[2] === "notskill")) add(r.rows, `skills ${folderLabel(w[1]!)}/`, "present"); // the folder itself: absent or empty on another host is a difference too
    if ((w[0] === "claude" || w[0] === "codex" || w[0] === "skills") && w[2] === "unreadable") r.unreadable.push(w.slice(3).join(" "));
    else if (w[0] === "skills" && w[2] === "skill" && w.length === 7 && w[4]!.startsWith("tree=") && w[5]!.startsWith("files=") && w[6]!.startsWith("version=")) add(r.rows, `skills ${folderLabel(w[1]!)}/${w[3]}`, `${w[4]} ${w[5]} ${w[6]}`);
    else if (w[0] === "skills" && w[2] === "skill" && w.length === 6 && w[4]!.startsWith("link=") && w[5] === "kind=symlink") add(r.rows, `skills ${folderLabel(w[1]!)}/${w[3]}`, `${w[4]} ${w[5]}`);
    else if (w[0] === "skills" && w[2] === "notskill" && w.length === 4) add(r.rows, `skills ${folderLabel(w[1]!)}/${w[3]}`, "notskill");
    else if (w[0] === "skills" && w[2] === "notskill" && w.length === 6 && w[4]!.startsWith("tree=") && w[5]!.startsWith("files=")) add(r.rows, `skills ${folderLabel(w[1]!)}/${w[3]}`, `notskill ${w[4]} ${w[5]}`);
    else if (w[0] === "skills" && (w[2] === "absent" || w[2] === "empty") && w.length === 3) add(r.rows, `skills ${folderLabel(w[1]!)}/`, w[2]);
    else if (w[0] === "claude" && w[2] === "plugin" && w.length === 7) add(r.rows, `claude ${w[3]}`, `${w[4]} ${w[5]} ${w[6]}`);
    else if (w[0] === "claude" && w[2] === "market" && w.length === 6) add(r.rows, `claude market ${w[3]}`, `${w[4]} ${w[5]}`);
    else if (w[0] === "codex" && w[2] === "plugin" && w.length === 5) add(r.rows, `codex ${w[3]}`, `${w[4]} -`);
    else if (w[0] === "codex" && w[2] === "catalog" && w.length === 4) add(r.rows, "codex catalog", `- ${w[3]}`);
    else r.unreadable.push(`an unrecognized line (${oneWord(line.slice(0, 40))})`);
  }
  if (end !== seen) r.unreadable.push(end === undefined ? "no end line: the report is truncated" : `the end line says ${end} lines, ${seen} found: the report is truncated or joined`);
  return r;
}
/** The last two path steps of a report's folder (`.claude/skills`): the same folder on another host has another home, so the whole path is not the key. */
export const folderLabel = (dir: string) => dir.split("/").filter(Boolean).slice(-2).join("/");
const add = (m: Map<string, string>, k: string, v: string) => m.set(k, m.has(k) ? [...new Set([...m.get(k)!.split(" | "), v])].sort().join(" | ") : v);

/** What differs between hosts' reports (a name and the report text each). rc 1 when a report has an unreadable line or no host line, or fewer than two reports are given. */
export function pluginDrift(reports: { name: string; text: string }[], kind: "plugins" | "skills" = "plugins"): { lines: string[]; rc: number } {
  const r = drift(reports, kind);
  // Controls as \xNN, format characters (a bidi override, a zero-width space) as \u{HEX}: nothing in a report reorders or hides what the terminal shows.
  return { lines: r.lines.map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/gu, (c) => { const cp = c.codePointAt(0)!; return cp < 0x100 ? `\\x${cp.toString(16).padStart(2, "0")}` : `\\u{${cp.toString(16)}}`; })), rc: r.rc };
}

/** A report with no kind is a plugins report (older reports have none); a skills report always names its kind, so a skills report never passes as plugins and the other way round. */
function drift(reports: { name: string; text: string }[], kind: "plugins" | "skills"): { lines: string[]; rc: number } {
  const lines: string[] = [];
  let rc = 0;
  const hosts: { host: string; rows: Map<string, string> }[] = [];
  for (const rep of reports) {
    const p = parseReport(rep.text);
    if (p.host !== undefined && hosts.some((h) => h.host === p.host)) {
      lines.push(`unreadable ${p.host} duplicate host name`);
      rc = 1;
      continue;
    }
    if (p.host === undefined) {
      lines.push(`unreadable ${oneWord(rep.name)} no host line`);
      rc = 1;
      continue;
    }
    if ((p.kind ?? "plugins") !== kind) {
      lines.push(`unreadable ${p.host} is a ${p.kind ?? "plugins (no kind)"} report, not a ${kind} report`);
      rc = 1;
      continue;
    }
    if (kind === "plugins" ? p.skillsRows : p.pluginRows) p.unreadable.push(`${kind === "plugins" ? "skills" : "plugin"} rows in a ${kind} report`);
    for (const u of p.unreadable) {
      lines.push(`unreadable ${p.host} ${u}`);
      rc = 1;
    }
    hosts.push({ host: p.host, rows: p.rows });
  }
  if (reports.length < 2) {
    lines.push("unreadable need at least two reports to compare");
    rc = 1;
  }
  const keys = [...new Set(hosts.flatMap((h) => [...h.rows.keys()]))].sort();
  for (const k of keys) {
    const vals = hosts.map((h) => h.rows.get(k));
    if (new Set(vals).size === 1) continue;
    lines.push(`drift ${k}: ${hosts.map((h, i) => `${h.host} ${vals[i] ?? (kind === "skills" ? "no row" : "absent")}`).join(" | ")}`);
  }
  return { lines, rc };
}
