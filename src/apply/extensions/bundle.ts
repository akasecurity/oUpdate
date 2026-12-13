// The reviewed-bundle tree hash, tree.sha256 "v1". A reviewed bundle is a directory <stateDir>/reviewed/pi-package/<name>@<version>/
// of four files:
//   package.json, package-lock.json   what is installed from;
//   .npmrc                            "legacy-peer-deps=true": the setting the lock was resolved with, so no flag is needed to install it;
//   tree.sha256                       one line, "v1 <64 lowercase hex>": the hash of the tree the install produces.
// A consumer copies package.json, package-lock.json and .npmrc into an empty directory D and runs, with nothing added or dropped,
//   npm ci --prefix D --ignore-scripts --no-audit --no-fund
// then computes the hash below over D/node_modules and compares it with tree.sha256.
// The hex is the sha256 of the tree, computed over <prefix>/node_modules without following a symlink:
//   - a regular file is one line  "f <x|-> <sha256 of its contents, lowercase hex> <relpath>"  (x when the owner-execute bit, 0100,
//     is set, else "-"; no other mode bit counts, so a umask cannot change the hash);
//   - a symlink is one line  "l <target> <relpath>"  (the target as readlink gives it);
//   - a directory has no line; node_modules/.package-lock.json (npm's hidden lockfile) is left out;
//   - relpath is the path below node_modules with "/" separators and no leading "./" or "/";
//   - the lines are sorted bytewise (UTF-8 bytes) by relpath, joined with "\n" (none after the last), and hashed with sha256.
// A bundle is written once and never replaced. The launcher that installs from a bundle reimplements this; keep the two the same.

import type { TreeEntry } from "../tree.ts";
import { sha256Hex } from "../../waiver.ts";

const enc = new TextEncoder();

/** The v1 tree hash of a node_modules tree read as a Map (tree.ts readTreeAt: keys are paths below node_modules). */
export function treeSha256V1(files: Map<string, TreeEntry>): string {
  const lines: { key: Uint8Array; line: string }[] = [];
  for (const [rel, e] of files) {
    if (rel === "." || rel === ".package-lock.json" || e.kind === "dir") continue;
    lines.push({ key: enc.encode(rel), line: e.kind === "link" ? `l ${e.target} ${rel}` : `f ${e.mode & 0o100 ? "x" : "-"} ${sha256Hex(e.bytes)} ${rel}` });
  }
  lines.sort((a, b) => Buffer.compare(a.key, b.key));
  return sha256Hex(enc.encode(lines.map((l) => l.line).join("\n")));
}
