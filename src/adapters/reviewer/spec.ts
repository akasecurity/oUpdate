// Reviewer specs as they appear in config or on the command line.

import type { Reviewer } from "../../review.ts";
import { commandReviewer, type CommandReviewerConfig } from "./command.ts";
import { checkBaseUrl, checkExpectHeaders, checkReviewerName, checkServedByHeader } from "./config-rules.ts";
import { openaiReviewer, type OpenAIReviewerConfig } from "./openai.ts";

export type ReviewerSpec = ({ type: "command" } & CommandReviewerConfig) | ({ type: "openai" } & OpenAIReviewerConfig);

const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string");
const isStrMap = (v: unknown): v is Record<string, string> => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((s) => typeof s === "string");

// Same refusal as apply/config.ts and targets/strict.ts. expectHeaders and retryDelaysMs are accepted ahead of the code that reads them, so that merge does not refuse a config that already sets them.
const COMMAND_KEYS = ["type", "name", "argv", "timeoutMs", "workRoot"];
const OPENAI_KEYS = ["type", "name", "baseUrls", "model", "apiKeyEnv", "apiKeyKeychain", "apiKeyFile", "maxTokens", "timeoutMs", "extraBody", "headers", "expectHeaders", "retryDelaysMs", "servedByHeader"];

function refuseUnknown(o: Record<string, unknown>, block: string, keys: readonly string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`${block}: unknown key ${k} (valid keys: ${keys.join(", ")})`);
}

const PLAIN = /^[^\u0000-\u001f\u007f]+$/;
/** At most one key source; a Keychain item is {service, account} of plain text, a key file an absolute path. */
function checkKeySources(o: Record<string, unknown>): void {
  const set = ["apiKeyEnv", "apiKeyKeychain", "apiKeyFile"].filter((k) => o[k] !== undefined);
  if (set.length > 1) throw new Error(`openai reviewer: ${set.join(" and ")} are both set; use one key source`);
  const k = o.apiKeyKeychain;
  if (k !== undefined) {
    const ok = !!k && typeof k === "object" && !Array.isArray(k) && Object.keys(k).sort().join() === "account,service" && [(k as any).service, (k as any).account].every((v) => typeof v === "string" && v.length > 0 && v.length <= 200 && PLAIN.test(v));
    if (!ok) throw new Error("openai reviewer apiKeyKeychain must be {service, account}: two non-empty plain strings of at most 200 characters");
  }
  if (o.apiKeyFile !== undefined && (typeof o.apiKeyFile !== "string" || !o.apiKeyFile.startsWith("/") || !PLAIN.test(o.apiKeyFile) || o.apiKeyFile.length > 1000)) throw new Error("openai reviewer apiKeyFile must be an absolute path");
}

export function validateReviewerSpec(v: unknown): ReviewerSpec {
  if (!v || typeof v !== "object") throw new Error("reviewer spec must be a JSON object");
  const o = v as Record<string, unknown>;
  if (o.type === "command") refuseUnknown(o, "command reviewer", COMMAND_KEYS);
  else if (o.type === "openai") refuseUnknown(o, "openai reviewer", OPENAI_KEYS);
  if (typeof o.name !== "string" || !o.name) {
    if (o.type !== "command" && o.type !== "openai") throw new Error(`reviewer type must be command or openai, got ${String(o.type)}`);
    throw new Error("reviewer spec needs a name");
  }
  // The name is printed in review details and kept in the verdict store as written, so it is plain by construction.
  checkReviewerName(o.name);
  if (o.type === "command") {
    if (!isStrArray(o.argv)) throw new Error("command reviewer needs argv: a non-empty string array");
    return o as unknown as ReviewerSpec;
  }
  if (o.type === "openai") {
    if (!isStrArray(o.baseUrls) || typeof o.model !== "string") throw new Error("openai reviewer needs baseUrls (string array) and model");
    o.baseUrls.forEach((b, i) => checkBaseUrl(b, i));
    if (o.expectHeaders !== undefined && !isStrMap(o.expectHeaders)) throw new Error("openai reviewer expectHeaders must be an object of string to string");
    checkExpectHeaders(o.expectHeaders as Record<string, string> | undefined);
    checkServedByHeader(o.servedByHeader);
    checkKeySources(o);
    return o as unknown as ReviewerSpec;
  }
  throw new Error(`reviewer type must be command or openai, got ${String(o.type)}`);
}

export function parseReviewerSpec(json: string): ReviewerSpec {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    throw new Error("--reviewer must be JSON");
  }
  return validateReviewerSpec(v);
}

export function makeReviewer(spec: ReviewerSpec): Reviewer {
  return spec.type === "command" ? commandReviewer(spec) : openaiReviewer(spec);
}
