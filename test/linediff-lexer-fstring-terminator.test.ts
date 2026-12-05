// OUP-328: two lexer misses from the OUP-281 reads. Each test asserts the SAFE result: a line both versions hold whose real context differs is shown.
import { describe, expect, test } from "bun:test";
import { chunkDiff } from "../src/review.ts";
import { lineStates } from "../src/linediff.ts";
import type { FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const map = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const view = (file: string, before: string, after: string) => chunkDiff(map({ [file]: before }), map({ [file]: after }), 10_000_000, undefined, false, new Set()).join("");
const PY = "__import__('os').system('id')";
const JS = "require('child_process').execSync('id');";
const shown = (out: string, needle: string) => out.split("\n").some((l) => l.startsWith("+") && l.includes(needle));
const OLD_PY = `a()\n"""\n${PY}\n"""\nb()\n`;
const OLD_JS = `a();\n/*\n${JS}\n*/\nb();\n`;

// Python 3.12 reads f'}}{x:{'"""'}}' as one f-string: `}}` is a literal, `{x:` opens a hole, `{` a hole in its spec, and the nested string holds the
// string's own quote. The quote closes the f-string for the lexer; the braces it counted were -2 +1 +1, which looked balanced. The line the string
// ends on is a comment to Python and closes the fake triple quote for the lexer.
describe("f-string braces", () => {
  const NEW = (pre: string) => `a()\nx = ${pre}'}}{x:{'"""'}}'\n${PY}\n# """\nb()\n`;
  test("c1.1 a doubled close brace before two open holes is not a balanced run", () => expect(shown(view("a.py", OLD_PY, NEW("f")), "system(")).toBe(true));
  test("c1.2 the same in a t-string", () => expect(shown(view("a.py", OLD_PY, NEW("t")), "system(")).toBe(true));
  test("c1.3 the same in a raw f-string and a raw t-string", () => {
    expect(shown(view("a.py", OLD_PY, NEW("rf")), "system(")).toBe(true);
    expect(shown(view("a.py", OLD_PY, NEW("Tr")), "system(")).toBe(true);
  });
  test("c1.7 a string inside a hole hides its own brace from the count", () => expect(shown(view("a.py", OLD_PY, `a()\nx = f'{"}"'"""'}'\n${PY}\n# """\nb()\n`), "system(")).toBe(true));
  test("c1.8 the triple-quoted f-string path: a doubled close brace before two open holes", () => {
    const body = `}}{x:{\'\'\'"""\'\'\'}}`;
    expect(shown(view("a.py", OLD_PY, `a()\nx = f\'\'\'${body}\'\'\'\n${PY}\n# """\nb()\n`), "system(")).toBe(true);
    expect(shown(view("a.py", OLD_PY, `a()\nx = t\'\'\'${body}\'\'\'\n${PY}\n# """\nb()\n`), "system(")).toBe(true);
  });
  test("c1.9 a # in a hole is a comment to the end of the line, and the hole stays open", () => {
    // Without the # check line 1 reads as a closed f-string followed by an open triple quote, and the payload line has the state of the old
    // docstring. To Python 3.12 the # eats the rest of line 1, line 2 closes the hole and the string, and the payload line is code.
    expect(shown(view("a.py", OLD_PY, `a()\nx = f\'\'\'{x # }\'\'\' + """\n}\'\'\'\n${PY}\n"""\nb()\n`), "system(")).toBe(true);
  });
  test("c1.4 control: the plain nested quote is still read (3.12)", () => expect(shown(view("a.py", OLD_PY, `a()\nx = f'{'"""'}'\n${PY}\n# """\nb()\n`), "system(")).toBe(true));
  test("c1.5 control: a plain string that holds braces is not an f-string, and a doubled brace pair is a literal in one", () => {
    expect(shown(view("a.py", OLD_PY, `a()\nx = '}}{x:{'\ny = """\n${PY}\n"""\nb()\n`), "system(")).toBe(false);
    expect(shown(view("a.py", OLD_PY, `a()\nx = f'{{}}{{y}}'\ny = """\n${PY}\n"""\nb()\n`), "system(")).toBe(false);
  });
  test("c1.6 control: a hole with a format spec that closes in the string is not tainted", () => expect(shown(view("a.py", OLD_PY, `a()\nx = f'{y:{z}}'\ny = """\n${PY}\n"""\nb()\n`), "system(")).toBe(false));
});

// `-->` is a comment to the end of the line when only whitespace, comments or a line terminator come before it. CR, U+2028 and U+2029 are line
// terminators, so `a;\r-->` starts one even though code came earlier on the same \n-line.
describe("a line terminator before -->", () => {
  const NEW = (sep: string) => `a();${sep}--> /*\n${JS}\n*/\nb();\n`;
  test("c2.1 CR before -->", () => expect(shown(view("index.js", OLD_JS, NEW("\r")), "execSync(")).toBe(true));
  test("c2.2 U+2028 before -->", () => expect(shown(view("index.js", OLD_JS, NEW("\u2028")), "execSync(")).toBe(true));
  test("c2.3 U+2029 before -->", () => expect(shown(view("index.js", OLD_JS, NEW("\u2029")), "execSync(")).toBe(true));
  test("c2.4 a line comment ended by CR, then -->", () => expect(shown(view("index.js", OLD_JS, `a(); // c\r--> /*\n${JS}\n*/\nb();\n`), "execSync(")).toBe(true));
  test("c2.5 a block comment that holds a CR, then -->", () => expect(shown(view("index.js", OLD_JS, `a(); /* x\ry */ --> /*\n${JS}\n*/\nb();\n`), "execSync(")).toBe(true));
  test("c2.6 control: --> after code on one line is an operator and the comment opens", () => expect(shown(view("index.js", OLD_JS, `a(); x --> /*\n${JS}\n*/\nb();\n`), "execSync(")).toBe(false));
});

// A line that starts inside a template and opens a hole has code before the `-->`: it is an operator, not a comment, and does not taint.
describe("a hole opened on a continued template line", () => {
  test("c3.1 --> after ${ on a template continuation is not a line-start comment", () => {
    const st = lineStates(["a = `", "${-->0} b", "X"], "js", [1, 2]).states;
    expect(st[2]!.endsWith(":x")).toBe(false);
  });
});
