// Where a reviewer's API key is read from: an environment variable (`apiKeyEnv`, as before), a macOS Keychain item (`apiKeyKeychain`) or a key file (`apiKeyFile`).
// The key is never in the config, never on a command line. A source that is set but cannot give a key is a problem with a reason, not a silent request without a key.

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export interface KeyConfig {
  apiKeyEnv?: string;
  apiKeyKeychain?: { service: string; account: string };
  apiKeyFile?: string;
}
export interface KeyDeps {
  env?: Record<string, string | undefined>;
  /** Runs argv with no stdin; the exit code and stdout. Default: Bun.spawnSync with a 10 s limit. */
  run?: (argv: string[]) => { code: number; out: string };
  /** A file's kind, mode and owner without following a link, and its text; undefined when it cannot be read. Default: lstat and read. */
  file?: (path: string) => { regular: boolean; mode: number; uid: number; size: number; text: () => string } | undefined;
  uid?: number;
}
/** `missing`: a Keychain lookup that found no such item (exit 44), as opposed to one that could not look (locked, denied). */
export type KeyResult = { key?: string; problem?: string; missing?: boolean };

/** The Keychain read: `security find-generic-password -s SERVICE -a ACCOUNT -w` (the key is on stdout, never on argv). */
export const SECURITY = "/usr/bin/security";
export const keychainArgv = (k: { service: string; account: string }): string[] => [SECURITY, "find-generic-password", "-s", k.service, "-a", k.account, "-w"];

const realRun = (argv: string[]): { code: number; out: string } => {
  try {
    const r = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
    return { code: r.exitCode ?? 1, out: r.stdout.toString() };
  } catch {
    return { code: 127, out: "" };
  }
};
/** Opened without following a link and without blocking on a FIFO, and read through the descriptor it was checked on (no swap between the check and the read). */
const realFile = (p: string) => {
  let fd: number;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ELOOP" ? { regular: false, mode: 0, uid: -1, size: 0, text: () => "" } : undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return { regular: false, mode: st.mode & 0o7777, uid: st.uid, size: st.size, text: () => "" };
    }
    return {
      regular: true,
      mode: st.mode & 0o7777,
      uid: st.uid,
      size: st.size,
      text: () => {
        try {
          return readFileSync(fd, "utf8");
        } finally {
          closeSync(fd);
        }
      },
    };
  } catch {
    try {
      closeSync(fd);
    } catch {}
    return undefined;
  }
};
/** Longest key file read: a key is a short line. */
export const MAX_KEY_BYTES = 4096;
const oneLine = (s: string) => s.replace(/\r?\n$/, "");

/** The key for a config, or why not. No source set: no key and no problem (a local model needs none). */
export function readApiKey(cfg: KeyConfig, deps: KeyDeps = {}): KeyResult {
  if (cfg.apiKeyKeychain) {
    const r = (deps.run ?? realRun)(keychainArgv(cfg.apiKeyKeychain));
    if (r.code === 44) return { problem: `Keychain item ${cfg.apiKeyKeychain.service} does not exist`, missing: true };
    if (r.code !== 0) return { problem: `Keychain item ${cfg.apiKeyKeychain.service} cannot be read (exit ${r.code}: missing, or the keychain is locked)` };
    const key = oneLine(r.out);
    if (/[\r\n]/.test(key)) return { problem: `Keychain item ${cfg.apiKeyKeychain.service} holds more than one line` };
    return key ? { key } : { problem: `Keychain item ${cfg.apiKeyKeychain.service} is empty` };
  }
  if (cfg.apiKeyFile) {
    const f = (deps.file ?? realFile)(cfg.apiKeyFile);
    if (!f) return { problem: "the key file cannot be read" };
    if (!f.regular) return { problem: "the key file is not a regular file (a link or a device is not followed)" };
    if (f.mode & 0o077) return { problem: `the key file is readable by others (mode ${f.mode.toString(8)}): chmod 600` };
    if (f.uid !== (deps.uid ?? process.getuid?.())) return { problem: "the key file belongs to another user" };
    if (f.size > MAX_KEY_BYTES) return { problem: `the key file is over ${MAX_KEY_BYTES} bytes` };
    const key = oneLine(f.text());
    if (/[\r\n]/.test(key)) return { problem: "the key file holds more than one line" };
    return key ? { key } : { problem: "the key file is empty" };
  }
  if (cfg.apiKeyEnv) return { key: (deps.env ?? process.env)[cfg.apiKeyEnv] || undefined };
  return {};
}

/** Where the key comes from, for a message: never the key, and never the file's path or the account. */
export function keyLabel(cfg: KeyConfig): string {
  return cfg.apiKeyKeychain ? `Keychain item ${cfg.apiKeyKeychain.service}` : cfg.apiKeyFile ? "key file" : (cfg.apiKeyEnv ?? "api");
}
