import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LONG_TEXT_MAX } from "../src/install-closure.ts";

// The searches are asked about install text up to LONG_TEXT_MAX, so the running runtime is asked about that length. Each row takes its pattern from the source and asks for one match over a text of exactly that length.
const src = (file: string) => readFileSync(join(import.meta.dir, "..", "src", file), "utf8");
const closure = src("install-closure.ts");
const prepass = src("prepass.ts");

// The regex literal that follows `before` and ends at `after` in the source.
function literal(text: string, before: string, after: string): RegExp {
  const from = text.indexOf(before);
  expect(from).toBeGreaterThanOrEqual(0);
  const start = from + before.length;
  const end = text.indexOf(after, start);
  expect(end).toBeGreaterThan(start);
  return new RegExp(text.slice(start, end));
}
// A part of a pattern that the source builds from strings: the part must still be there as written.
function part(text: string, written: string, pattern: RegExp): RegExp {
  expect(text).toContain(written);
  return pattern;
}

const rows: [string, () => RegExp, string, string, string][] = [
  ["a bracketed key", () => literal(closure, "const LITERAL_KEY_SCANS = [\n  /", "/g,"), "[", "a", "]"],
  ["a bracketed key, continued lines", () => literal(closure, "/g,\n  /", "/g,\n];"), "[", "a", "]"],
  ["a destructuring brace", () => part(closure, String.raw`\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}`, /\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/), "{", "{}", "}"],
  ["a computed chain", () => literal(closure, "const COMPUTED_CHAIN = /", "/g;"), "][", "a", "]"],
  ["a member chain", () => literal(closure, "const MEMBERS_AT = /", "/y;"), "[", "a", "]"],
  ["an invoker", () => part(closure, String.raw`(?:(?:[\w$]+\s*\.\s*)*(?:call|apply)|`, /^(?:[\w$]+\s*\.\s*)*(?:call|apply)$/), "", "a.", "call"],
  ["a plain string argument", () => literal(closure, "function literalText(arg: string): string | undefined {\n  const m = /", "/.exec(arg);"), "`", "a", "`"],
  ["a loader alias", () => part(closure, String.raw`(?:\s*(?:\?\.|\.)\s*(?:require|main|parent))*(?![\w$])`, /require(?:\s*(?:\?\.|\.)\s*(?:require|main|parent))*(?![\w$])/), "require", ".main", ""],
  ["a for head", () => literal(closure, "when the next token is not a name).\n  names(/", "/g, other, bound);"), "for(", "(", "a of"],
  ["an index write", () => literal(closure, "const INDEX_WRITE = /", "/y;"), "", ")", "="],
  ["a member write", () => literal(closure, "for (const m of text.matchAll(/(?=[A-Za-z_$])", "/g)) {"), "a", ".a", "="],
  ["a string in a value", () => literal(closure, "const masked = x.replace(/", "/g, (m) => {"), '"', "a", '"'],
  ["a dotted name", () => literal(closure, "of a name (`o.p`) is what the name holds: a parameter's call-site arguments, a bound object.\n  if (/", "/.test(t)) {"), "a", ".a", ""],
  ["a run of ./", () => literal(closure, "if (!afterCd && /", "/.test(token)) {"), "", "./", ""],
  ["a path up to a shell", () => literal(closure, '(head.t.startsWith("/") || /', "/.test(head.t))"), "", "../", "bin/a"],
  ["a flag of doas", () => literal(closure, 'sudoOpt(w[i]!).kind === "next" : /', "/.test(w[i]!)"), "-", "A", "u"],
  ["a python exec call", () => literal(prepass, "const EXEC_CALL_RE = /", "/;"), ";exec", ")", "("],
  ["a python call with parentheses", () => part(prepass, 'const WRAP = String.raw`(?:\\s*\\))*`;', /exec(?:\s*\))*\s*\(/), "exec", ")", "("],
];

test.each(rows)("%s is still answered at the limit", (_name, pattern, head, unit, tail) => {
  const room = LONG_TEXT_MAX - head.length - tail.length;
  const text = head + unit.repeat(Math.floor(room / unit.length)) + tail;
  expect(text.length).toBeGreaterThan(LONG_TEXT_MAX - unit.length);
  const m = pattern().exec(text);
  expect(m === null ? -1 : m.index + m[0].length).toBe(text.length);
});
