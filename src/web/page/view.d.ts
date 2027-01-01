// The types of view.js, for the tests; the page itself is plain JavaScript.
export const SPAN_DAYS: number;
export function size(bytes: number | null | undefined): string;
export interface EntryRow {
  kind: "unclaimed" | "claimed" | "unknown";
  name: string;
  bytes: number | null;
  size: string;
  path: string;
  claims: string[];
}
export interface View {
  computer: string;
  readAt: string;
  software: {
    headline: string;
    lines: string[];
    rows: { name: string; versions: string; days: number; checked: boolean; failed: boolean; width: number }[];
    today: string;
    more: string | null;
  };
  held: { cards: { title: string; why: string | null; findings: string | null; undo: string; locked: boolean }[]; more: string | null };
  models: {
    title: string;
    listed: string | null;
    notes: string[];
    bar: { kind: EntryRow["kind"]; bytes: number; label: string }[];
    total: string | null;
    groups: { kind: EntryRow["kind"]; title: string; rows: EntryRow[] }[];
  };
  last: { title: string; times: string | null; headline: string; notes: string[]; failed: { name: string; text: string }[]; updated: string[]; more: string | null };
}
export function view(status: unknown, now: Date): View | null;
