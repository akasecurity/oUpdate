// The readable text inside an image, font or PDF. A file with such a signature can still be run (a shell goes on past a line it
// cannot read, and `require` reads any extension), so its text is shown to the reviewer instead of a hash alone. All of it is
// shown: no rule here decides which part a shell or an interpreter would read.
import { benignBinary } from "./benign-binary.ts";

/** The most of a file's text a review takes; more than this is not shown, and the file holds. */
export const TEXT_CAP = 250_000;
/** A zip's end record. Python runs an archive appended to any file, and its members are compressed. */
const ZIP_END = "PK\x05\x06";
/** Stands for any stretch of bytes that are not text. */
const MARK = "·";
const utf8 = new TextDecoder("utf-8");

/** The bytes of one UTF-8 character at i that a terminal would show or that a script's line can hold, or 0. */
function readable(b: Uint8Array, i: number): number {
  const c = b[i]!;
  if ((c >= 0x20 && c < 0x7f) || (c >= 9 && c <= 13)) return 1;
  const n = c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
  if (!n || i + n > b.length) return 0;
  for (let k = 1; k < n; k++) if ((b[i + k]! & 0xc0) !== 0x80) return 0;
  return /^[^\p{C}\ufffd]$/u.test(utf8.decode(b.subarray(i, i + n))) ? n : 0;
}

const SHOWN: Record<string, string> = { "\t": "\\t", "\v": "\\v", "\f": "\\f", "\r": "\\r" };

/**
 * Every line of the file that holds a readable character, in order, as `+@offset text`; undefined once they pass the cap. NUL
 * bytes are left out first (a shell drops them, and UTF-16 text reads through).
 */
function textLines(bytes: Uint8Array): string[] | undefined {
  const out: string[] = [];
  let size = 0;
  let line = "";
  let at = -1;
  let real = false;
  let marked = false;
  const flush = () => {
    if (real) {
      const l = `+@${at} ${line.replace(/[\t\v\f\r]/g, (c) => SHOWN[c]!)}`;
      out.push(l);
      size += l.length + 1;
    }
    (line = ""), (at = -1), (real = false), (marked = false);
  };
  for (let i = 0; i < bytes.length && size <= TEXT_CAP && line.length <= TEXT_CAP; ) {
    const c = bytes[i]!;
    if (c === 0) i++;
    else if (c === 10) flush(), i++;
    else {
      if (at < 0) at = i;
      const w = readable(bytes, i);
      if (w) (line += w === 1 ? String.fromCharCode(c) : utf8.decode(bytes.subarray(i, i + w))), (real = true), (marked = false);
      else if (!marked) (line += MARK), (marked = true);
      i += w || 1;
    }
  }
  flush();
  return size <= TEXT_CAP ? out : undefined;
}

/**
 * What the reviewer gets beside the size and hash of an image, font or PDF: the whole new text, so a line that only now runs
 * is there too. Undefined when the file has to hold. An .eot always does: its mark is at byte 34, so the start of the file is
 * free for a native program or bytecode.
 */
export function binaryText(path: string, after: Uint8Array): string | undefined {
  if (/\.eot$/i.test(path) || !benignBinary(path, after)) return undefined;
  if (Buffer.from(after.buffer, after.byteOffset, after.byteLength).includes(ZIP_END, 0, "latin1")) return undefined;
  const lines = textLines(after);
  if (!lines) return undefined;
  const text = lines.length ? `readable text inside it (${MARK} marks bytes that are not text; @byte offset):\n${lines.join("\n")}` : "no readable text found inside it";
  return text.length > TEXT_CAP ? undefined : text;
}


const UNSHOWN = Object.fromEntries(Object.entries(SHOWN).map(([c, s]) => [s, c]));

/** The lines of binaryText as the deterministic scans read them: without the offsets, and each shown control character as itself. */
export const scanLines = (inside: string): string =>
  inside.split("\n").map((l) => l.replace(/^\+@\d+ /, "+").replace(/\\[tvfr]/g, (s) => UNSHOWN[s]!)).join("\n");

// A reviewer that sees the text without this calls it inert data, since nothing in the diff runs the file.
const RULE = "An image, font or PDF may appear by its lines, or list the readable text inside it. It can still be run as a script, by code outside this diff or a later release, so judge each `+` line under it as added code: a command, a fetch, a send or a credential read in it is an indicator even when the diff shows nothing that runs the file. Names, licenses and links that only describe the file are ordinary.\n";

/** The instruction for a diff (or one part of it) that shows a file's readable text; "" otherwise. */
export const binaryRule = (diff: string): string =>
  /^(?:\| )?(?:readable text inside it |[+-]@\d+ |=== .*\.(?:png|jpe?g|gif|ico|icns|webp|bmp|pdf|ttf|otf|eot|woff2?) \()/im.test(diff) ? RULE : "";
