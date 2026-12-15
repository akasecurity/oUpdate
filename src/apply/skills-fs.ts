// The real file reads behind `host --skills-inventory` (OUP-482): lstat only, links never followed, nothing written.

import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { readTreeAt } from "./tree.ts";
import type { SkillsFs } from "./skills-inventory.ts";

/** The skills folder reads. A skill's tree is read with nothing left out (side "candidate"), so a `.in_use` folder counts like any other. */
export const realSkillsFs: SkillsFs = {
  kind: async (p) => {
    try {
      return statSync(p).isDirectory() ? "dir" : "error";
    } catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      return c === "ENOENT" || c === "ENOTDIR" ? "absent" : "error";
    }
  },
  isDir: async (p) => {
    try {
      return lstatSync(p).isDirectory();
    } catch {
      return true; // cannot be told: let the tree read say why
    }
  },
  link: async (p) => {
    try {
      return lstatSync(p).isSymbolicLink() ? new Uint8Array(readlinkSync(p, "buffer")) : undefined;
    } catch {
      return undefined;
    }
  },
  listDir: async (p) => {
    try {
      return statSync(p).isDirectory() ? readdirSync(p) : undefined;
    } catch {
      return undefined;
    }
  },
  tree: (p) => readTreeAt(p, "candidate"),
};

/** A saved report as text: regular files only (a FIFO or device at the path would block the read for good); undefined when missing or not readable. */
export function readReportFile(f: string): string | undefined {
  try {
    return statSync(f).isFile() ? readFileSync(f, "utf8") : undefined;
  } catch {
    return undefined;
  }
}
