// The [build-system] table of a pyproject.toml: what pip runs to build an sdist. A new in-tree backend-path, a changed
// build-backend and a direct-URL build requirement each make the build run code the release brings or fetches.

export interface BuildSystem {
  backend?: string;
  backendPath: string[];
  requires: string[];
}

/** A pyproject.toml longer than this many characters is not parsed (the parser's time is linear, about 60 ms per MB, so this bounds it). */
export const MAX_PYPROJECT_CHARS = 2_000_000;

class Unreadable extends Error {}

/** A key that pip reads as a list: absent is empty, a lone string is one entry (pip does not type-check it), anything else is unreadable. */
function list(v: unknown): string[] {
  if (v === undefined) return [];
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  throw new Unreadable();
}

/** The [build-system] table; undefined when the text cannot be read (a syntax error, a key of an unreadable type, or longer than MAX_PYPROJECT_CHARS). No text reads as an empty table. */
export function readBuildSystem(toml: string | undefined): BuildSystem | undefined {
  if (toml === undefined) return { backendPath: [], requires: [] };
  if (toml.length > MAX_PYPROJECT_CHARS) return undefined;
  try {
    const t = (Bun.TOML.parse(toml) as { "build-system"?: Record<string, unknown> })["build-system"] ?? {};
    const be = t["build-backend"];
    if (be !== undefined && typeof be !== "string") return undefined;
    return { backend: be as string | undefined, backendPath: list(t["backend-path"]), requires: list(t.requires) };
  } catch {
    return undefined;
  }
}

/** A requirement that names where to fetch it from: `name [extras] @ url`, a VCS or URL form, or a local path. */
export const isDirectReference = (r: string): boolean => /^\s*[\w.-]+\s*(\[[^\]]*\])?\s*@\s*\S/.test(r) || /^\s*(git\+|hg\+|svn\+|bzr\+|https?:|file:|\.{1,2}\/|\/)/i.test(r);

/** `./_b`, `_b/` and `_b` are one path. */
const normPath = (p: string): string => p.trim().split("/").filter((x) => x !== "" && x !== ".").join("/") || ".";

/** The same backend: no backend is setuptools' legacy one, and `:__legacy__` on setuptools.build_meta is the same code. */
const normBackend = (b: string | undefined): string => {
  const x = (b ?? "setuptools.build_meta:__legacy__").trim();
  return x === "setuptools.build_meta:__legacy__" ? "setuptools.build_meta" : x;
};

export interface BuildSystemHold {
  kind: "build-backend-path" | "build-backend-changed" | "build-requires-url" | "build-system-unreadable";
  detail: string;
}

/**
 * The holds a pyproject.toml change raises; `oldText` undefined means the file is new. Only the change counts: what the old release had too is not raised.
 * A new file over MAX_PYPROJECT_CHARS, or one that does not parse, holds. An old file over the cap with a readable new one is compared as if it had no
 * entries for the backend-path and requirement holds (so an entry in both is raised once); the backend-changed hold needs the old value and is skipped.
 */
export function buildSystemHolds(oldText: string | undefined, newText: string): BuildSystemHold[] {
  const now = readBuildSystem(newText);
  if (!now) return [{ kind: "build-system-unreadable", detail: "pyproject.toml cannot be read, so its [build-system] is not checked" }];
  const read = readBuildSystem(oldText);
  const before: BuildSystem = read ?? { backendPath: [], requires: [] };
  const out: BuildSystemHold[] = [];
  const old = new Set(before.backendPath.map(normPath));
  const paths = now.backendPath.filter((p) => !old.has(normPath(p)));
  if (paths.length) out.push({ kind: "build-backend-path", detail: `new in-tree backend-path: ${paths.join(", ").slice(0, 200)}` });
  if (read && oldText !== undefined && now.backend !== undefined && normBackend(now.backend) !== normBackend(before.backend)) {
    out.push({ kind: "build-backend-changed", detail: `build-backend ${before.backend ?? "(none)"} -> ${now.backend}`.slice(0, 200) });
  }
  const urls = now.requires.filter((r) => isDirectReference(r) && !before.requires.includes(r));
  if (urls.length) out.push({ kind: "build-requires-url", detail: `new build requirement from a URL or path: ${urls[0]!.trim().slice(0, 200)}` });
  return out;
}
