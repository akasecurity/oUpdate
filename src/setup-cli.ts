// `oupdate setup [--provider ID] [--model NAME] [--base-url URL] [--key keychain[:SERVICE:ACCOUNT]|file:PATH|env[:NAME]|none] [--key-stdin] [--config FILE] [--dry-run] [--list]`

import { chmodSync, closeSync, lstatSync, openSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { readApiKey, SECURITY } from "./adapters/reviewer/key.ts";
import { makeReviewer } from "./adapters/reviewer/spec.ts";
import { buildSpec, parsePresets, runSetup, type KeyChoice, type SetupDeps, type SetupOpts } from "./setup.ts";

export interface SetupArgs extends Omit<SetupOpts, "provider" | "model" | "key" | "stateDir"> {
  provider?: string;
  model?: string;
  key?: KeyChoice;
  keyStdin: boolean;
  list: boolean;
  stateDir?: string;
}

export const SETUP_USAGE = "usage: oupdate setup [--provider ID|custom] [--model NAME] [--base-url URL (custom only)] [--key keychain[:SERVICE:ACCOUNT]|file:PATH|env[:NAME]|none] [--key-stdin] [--config FILE] [--state-dir DIR] [--dry-run] [--list]; exit 0 done, 1 the check or a write failed, 2 bad usage or input";

export function parseKey(v: string): KeyChoice {
  if (v === "none") return { kind: "none" };
  if (v === "keychain") return { kind: "keychain" };
  const parts = v.split(":");
  if (parts[0] === "keychain" && parts.length === 3 && parts[1] && parts[2]) return { kind: "keychain", service: parts[1], account: parts[2] };
  if (v.startsWith("file:") && v.length > 5) return { kind: "file", path: v.slice(5) };
  if (v === "env") return { kind: "env" };
  if (v.startsWith("env:") && v.length > 4) return { kind: "env", name: v.slice(4) };
  throw new Error(`--key ${v.startsWith("file") || v.startsWith("keychain") || v.startsWith("env") ? "is malformed" : "is not one of keychain, file:PATH, env or none"}`);
}

export function parseSetupArgs(argv: string[], home = homedir()): SetupArgs {
  const o: SetupArgs = { config: join(home, ".config", "oupdate", "config.json"), dryRun: false, keyStdin: false, list: false };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (seen.has(a)) throw new Error(`${a} was given more than once`);
    seen.add(a);
    const value = (max = 1024) => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      if (v.length > max) throw new Error(`${a} is too long (over ${max} characters)`);
      return v;
    };
    if (a === "--provider") o.provider = value(200);
    else if (a === "--model") o.model = value(200);
    else if (a === "--base-url") o.baseUrl = value();
    else if (a === "--key") o.key = parseKey(value());
    else if (a === "--config") o.config = value();
    else if (a === "--state-dir") o.stateDir = value();
    else if (a === "--key-stdin") o.keyStdin = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--list") o.list = true;
    else throw new Error(a.startsWith("--") ? `unknown flag ${a}\n${SETUP_USAGE}` : `unexpected argument ${a}\n${SETUP_USAGE}`);
  }
  if (!o.config.startsWith("/")) throw new Error("--config must be an absolute path");
  if (o.stateDir !== undefined && !o.stateDir.startsWith("/")) throw new Error("--state-dir must be an absolute path");
  if (o.keyStdin && o.key?.kind !== "file") throw new Error("--key-stdin creates a key file: use it with --key file:PATH");
  return o;
}

export const tmpName = (path: string): string => `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
export const realWrite = (path: string, text: string, tmpOf: (path: string) => string = tmpName): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = tmpOf(path);
  // The exclusive open comes first and outside the cleanup: when it fails (the name is taken) this call made nothing, so it removes nothing.
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
};
const realRemove = (path: string): void => unlinkSync(path);
const realExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
};
export const realWriteNew = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
};
export const realRead = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    // Only a file that is not there is "no file": a file that cannot be read (permissions, a folder) must stop the run, not be replaced.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

export interface SetupIo {
  out: (line: string) => void;
  /** A line typed by the user (a provider or model); undefined when there is no terminal. */
  ask?: (question: string) => Promise<string | undefined>;
  /** Everything on stdin (for --key-stdin). */
  stdin?: () => Promise<string>;
  /** Runs `security add-generic-password` with the terminal attached, so the item's value is typed at security's own prompt; returns its exit code. */
  addKeychainItem?: (service: string, account: string) => number;
  /** Deletes the Keychain item this run added when the check then fails; returns security's exit code. */
  deleteKeychainItem?: (service: string, account: string) => number;
  deps?: Partial<SetupDeps> & { home?: string };
}

export async function setupMain(a: SetupArgs, io: SetupIo): Promise<number> {
  const presets = parsePresets();
  if (a.list) {
    for (const p of presets) io.out(`${p.id}\t${p.name}\t${p.apiBase}\t${p.local ? "no key" : p.env.join(",")}`);
    return 0;
  }
  let provider = a.provider;
  let model = a.model;
  if (!provider && io.ask) provider = (await io.ask(`provider (${presets.map((p) => p.id).join(", ")}, custom): `))?.trim();
  if (!provider) {
    io.out(`setup stopped: no provider (--provider ID, or --list to see them)`);
    return 2;
  }
  if (!model && io.ask) model = (await io.ask("model name: "))?.trim();
  if (!model) {
    io.out("setup stopped: no model (--model NAME)");
    return 2;
  }
  const local = presets.find((p) => p.id === provider)?.local;
  const key: KeyChoice = a.key ?? (local ? { kind: "none" } : { kind: "keychain" });
  const user = io.deps?.user ?? userInfo().username;
  // A Keychain item that is not there yet is added at security's own prompt (a terminal only; never a value on a command line).
  let added: { service: string; account: string } | undefined;
  if (key.kind === "keychain" && !a.dryRun) {
    let spec;
    try {
      spec = buildSpec({ provider, model, ...(a.baseUrl ? { baseUrl: a.baseUrl } : {}), key, config: a.config, stateDir: "/srv/state", dryRun: false }, { presets, user });
    } catch {
      spec = undefined; // runSetup reports it
    }
    const item = spec?.type === "openai" ? spec.apiKeyKeychain : undefined;
    if (item && readApiKey({ apiKeyKeychain: item }, io.deps?.keyDeps).missing && io.addKeychainItem) {
      io.out(`Keychain item ${item.service} not found: adding it (type the key at the prompt)`);
      if (io.addKeychainItem(item.service, item.account) !== 0) {
        io.out("setup stopped: the Keychain item was not added");
        return 1;
      }
      added = item;
    }
  }
  const keyText = a.keyStdin ? await io.stdin?.() : undefined;
  const deps: SetupDeps = { presets, user, read: realRead, write: realWrite, exists: realExists, writeNew: realWriteNew, remove: realRemove, makeReviewer, ...(keyText !== undefined ? { keyText } : {}), ...io.deps };
  const r = await runSetup({ provider, model, ...(a.baseUrl ? { baseUrl: a.baseUrl } : {}), key, config: a.config, stateDir: a.stateDir ?? join(io.deps?.home ?? homedir(), ".local", "state", "oupdate"), dryRun: a.dryRun }, deps);
  let lines = r.lines;
  if (!r.ok && added) {
    const gone = io.deleteKeychainItem?.(added.service, added.account) === 0;
    const note = gone
      ? "the Keychain item this run added was removed"
      : `the Keychain item ${added.service} this run added is still there: remove it with security delete-generic-password -s ${added.service} -a ${added.account}`;
    const none = lines.includes("nothing was written");
    lines = none ? lines.map((l) => (l === "nothing was written" ? (gone ? `${note}; nothing else was written` : note) : l)) : [...lines, note];
  }
  for (const l of lines) io.out(l);
  return r.ok ? 0 : r.usage ? 2 : 1;
}

/** The terminal-attached `security add-generic-password` (no -w value: security prompts). */
export const realAddKeychainItem = (service: string, account: string, security: string = SECURITY): number =>
  Bun.spawnSync([security, "add-generic-password", "-s", service, "-a", account, "-w"], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exitCode ?? 1;



/** The `security delete-generic-password` for an item this run added (no value involved). */
export const realDeleteKeychainItem = (service: string, account: string, security: string = SECURITY): number =>
  Bun.spawnSync([security, "delete-generic-password", "-s", service, "-a", account], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode ?? 1;
