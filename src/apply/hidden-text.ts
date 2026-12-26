// What a person reviewing a skill does not see and a model still reads (OUP-822; one reader missed instructions written in tag characters).
// Two rules, neither switched off by the script or language around a character:
//  - every control character holds, except tab, newline and the carriage return of a CR LF (escapes, backspace and a lone CR make a terminal
//    show other text than the file holds; most others show as nothing);
//  - every invisible character (format, default-ignorable, variation selectors, the blank braille cell) is counted over the whole skill, file
//    names included, and SPREAD_LIMIT of them hold. Two in a row, one tag character or one bidi override hold by themselves.
// The only ones not counted are the forms of ORDINARY, which ordinary text is written with.
// Not caught: fewer than SPREAD_LIMIT (a variation selector can carry a byte, so seven carry seven bytes); bits written by putting or leaving
// out an ORDINARY form beside the visible character it needs; and what is not an invisible character at all (kinds of space, spaces at a
// line's end, look-alike letters, private-use characters).

import type { TreeEntry } from "./tree.ts";

const TAG = /[\u{E0000}-\u{E007F}]/u;
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu;
const RUN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]{2,}/u;
/** An override reorders what is shown; ordinary right-to-left text uses marks and isolates, not these. */
const OVERRIDE = /[\u202D\u202E]/u;
const CONTROL = /[^\P{Cc}\t]/u;
/** A hidden message needs many. The 2,280 files of the real skills measured held none outside ORDINARY. */
const SPREAD_LIMIT = 8;

const ARABIC = "(?=\\p{L})\\p{Script=Arabic}";
const RTL_LETTER = "(?=\\p{L})[\\p{Script=Arabic}\\p{Script=Hebrew}]";
const ORDINARY: RegExp[] = [
  // The flags of England, Scotland and Wales: a black flag and tag characters.
  /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu,
  // The selector that shows a pictograph as an emoji (never after a digit, # or *).
  /(?<=\p{Extended_Pictographic})\uFE0F/gu,
  // A keycap: the selector between a digit, # or * and the enclosing key.
  /(?<=[0-9#*])\uFE0F(?=\u20E3)/gu,
  // The joiner between two emoji (the first may carry its selector, taken out above, or a skin tone).
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}])\u200D(?=\p{Extended_Pictographic})/gu,
  // The non-joiner between two Arabic letters, as Persian is written.
  new RegExp(`(?<=${ARABIC})\\u200C(?=${ARABIC})`, "gu"),
  // A direction mark that touches a Hebrew or Arabic letter.
  new RegExp(`(?<=${RTL_LETTER})[\\u061C\\u200E\\u200F]|[\\u061C\\u200E\\u200F](?=${RTL_LETTER})`, "gu"),
];
/** The empty link a documentation site puts in a heading, as copied pages keep it: `## Title[U+200B](#title)`. */
const HEADING_ANCHOR = /\[\u200B\](?=\(#[^)\n]*\))/g;

/** A line without the invisible characters ordinary text is written with. */
const bare = (line: string) => ORDINARY.reduce((l, form) => l.replace(form, ""), /^#{1,6} /.test(line) ? line.replace(HEADING_ANCHOR, "[]") : line);

const points = (s: string) => [...s].slice(0, 6).map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");

function inLine(rest: string): string | undefined {
  const hit = RUN.exec(rest)?.[0] ?? TAG.exec(rest)?.[0] ?? OVERRIDE.exec(rest)?.[0] ?? CONTROL.exec(rest)?.[0];
  return hit === undefined ? undefined : points(hit);
}

export interface HiddenHit {
  path: string;
  /** The line in the file, from 1; 0 for the file's name. */
  line: number;
  points: string;
}

const MANY = `${SPREAD_LIMIT} invisible characters in the skill`;
/** Counts the invisible characters of one text after another; true from the SPREAD_LIMIT'th on. */
const counter = () => {
  let invisible = 0;
  return (rest: string) => (invisible += rest.match(INVISIBLE)?.length ?? 0) >= SPREAD_LIMIT;
};

/** The invisible characters of some texts that count towards the limit. */
const countIn = (texts: string[]) =>
  texts.reduce((n, t) => n + t.replace(/\r\n/g, "\n").split("\n").reduce((m, l) => m + (bare(l).match(INVISIBLE)?.length ?? 0), 0), 0);

/**
 * One count for a whole skill, as hiddenText makes it, to which each decoded text adds what decoding brought out: `more(written, decoded)` takes
 * a text as it stands in a file and the forms an agent may read it in, and says whether the skill now holds too many. The characters written
 * raw are in the first count, so only what a form has beyond them is added.
 */
export function skillCount(files: Map<string, TreeEntry>, folder: string): (written: string, decoded: string[][]) => string | undefined {
  const decoder = new TextDecoder("utf-8");
  let n = countIn([folder]);
  for (const [path, e] of files) n += countIn([path.slice(path.lastIndexOf("/") + 1), ...(e.kind === "file" ? [decoder.decode(e.bytes).replace(/^\uFEFF/, "")] : [])]);
  return (written, decoded) => {
    n += Math.max(0, ...decoded.map((d) => countIn(d) - countIn([written])));
    return n >= SPREAD_LIMIT ? MANY : undefined;
  };
}

/** The same rules over strings that are no file's lines, as an agent decodes them; what was hit, or undefined. */
export function hiddenIn(texts: string[]): string | undefined {
  const tooMany = counter();
  for (const text of texts) {
    for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
      const rest = bare(line);
      const hit = inLine(rest) ?? (tooMany(rest) ? MANY : undefined);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** The first hidden text of a tree's file names and text files, by path (invisible characters are counted across all of them, and `folder`, the
 *  skill's own folder name); a file that is not text is the unreadable-file rule's. */
export function hiddenText(files: Map<string, TreeEntry>, folder = ""): HiddenHit | undefined {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const tooMany = counter();
  const own = inLine(bare(folder)) ?? (tooMany(bare(folder)) ? MANY : undefined);
  if (own) return { path: "the skill's folder name", line: 0, points: own };
  for (const path of [...files.keys()].sort()) {
    const named = inLine(bare(path));
    if (named) return { path, line: 0, points: named };
    // Each entry's own name: a folder's is counted at the folder, not again in every path below it.
    if (tooMany(bare(path.slice(path.lastIndexOf("/") + 1)))) return { path, line: 0, points: MANY };
    const e = files.get(path)!;
    if (e.kind !== "file") continue;
    let text: string;
    try {
      text = decoder.decode(e.bytes);
    } catch {
      continue;
    }
    const lines = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const rest = bare(lines[i]!);
      const hit = inLine(rest);
      if (hit) return { path, line: i + 1, points: hit };
      if (tooMany(rest)) return { path, line: i + 1, points: MANY };
    }
  }
  return undefined;
}
