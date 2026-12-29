// Reviewer over any OpenAI-compatible /v1/chat/completions endpoint (a local
// model server, a proxy, or a hosted API). Base URLs are tried in order.

import { hasDuplicateKey } from "./json-keys.ts";
import { checkBaseUrl, checkExpectHeaders, checkReviewerName, checkServedByHeader, loopbackHost, loopbackName, type HostLookup } from "./config-rules.ts";
import { parseVerdict, ReviewerError, type Reviewer, type ReviewerFailure } from "../../review.ts";
import { scrub } from "../../scrub-url.ts";
import { keyLabel, readApiKey } from "./key.ts";
export { scrub };

export interface OpenAIReviewerConfig {
  name: string;
  baseUrls: string[];
  model: string;
  apiKeyEnv?: string;
  /** The key in a macOS Keychain item (`security find-generic-password -s service -a account -w`); at most one of apiKeyEnv, apiKeyKeychain and apiKeyFile. */
  apiKeyKeychain?: { service: string; account: string };
  /** The key in a file (absolute path, a regular file owned by the user with mode 600 or stricter). */
  apiKeyFile?: string;
  maxTokens?: number;
  timeoutMs?: number;
  extraBody?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Response headers a 2xx answer must carry. Names are compared case-insensitively, values exactly; a value ending in * accepts one value that starts with what precedes it. */
  expectHeaders?: Record<string, string>;
  /** Waits before each retry of a 503 or a refused connection (a local model cold-loading); default about 21 s in all; a 503's Retry-After can lengthen a wait (never shorten it) and earns one more try. */
  retryDelaysMs?: number[];
  /** The response header that names who served an answer (a router in front of several models). Absent: served-by is not read and stays unknown. */
  servedByHeader?: string;
}

/** The max_tokens a review asks for when the spec sets none. */
export const DEFAULT_MAX_TOKENS = 4096;
/** The temperature every request sends; an extraBody temperature, spread after it, replaces it. */
export const DEFAULT_TEMPERATURE = 0;

const COLD_LOAD_DELAYS_MS = [1000, 2000, 4000, 6000, 8000];
/** The longest a server's Retry-After is waited out: a larger one is waited 60 s, not longer, and the call is retried after it; the base's own time limit still ends any wait. */
export const RETRY_AFTER_CAP_MS = 60_000;

/** A Retry-After value (seconds, or an HTTP date) in milliseconds, capped; a date already passed is 0; undefined when the value is absent or not understood. */
export function retryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const v = value.trim();
  let ms: number;
  if (/^[0-9]{1,9}$/.test(v)) ms = Number(v) * 1000;
  else {
    // Only the HTTP date a server writes (Wed, 21 Oct 2026 07:28:00 GMT): Date.parse alone also takes things like "1.5" for a date.
    if (!/^[A-Za-z]{3}, [0-9]{2} [A-Za-z]{3} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(v)) return undefined;
    const at = Date.parse(v);
    if (!Number.isFinite(at)) return undefined;
    ms = Math.max(0, at - nowMs);
  }
  return Math.min(ms, RETRY_AFTER_CAP_MS);
}

/** The waits between tries, and whether the one extra try a Retry-After earns after the last fixed wait has been used. */
const backoff = (cfg: OpenAIReviewerConfig) => ({ plan: [...(cfg.retryDelaysMs ?? COLD_LOAD_DELAYS_MS), undefined] as (number | undefined)[], extended: false });

/** A wait that ends at once when the signal is already aborted (its abort event has passed and would never fire again), else when it fires or the wait is over. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((res, rej) => {
    if (signal.aborted) return rej(signal.reason);
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(signal.reason)), { once: true });
  });
}

/**
 * The wait before try k+1 after try k answered 503 with this Retry-After (null: no 503, or no header): the server's own time instead of the fixed wait, and, when the
 * fixed waits are used up, one more try after it. undefined: the call fails now.
 */
function nextWait(b: ReturnType<typeof backoff>, k: number, retryAfter: string | null): number | undefined {
  const ra = retryAfterMs(retryAfter);
  if (ra === undefined) return b.plan[k];
  if (b.plan[k] === undefined) {
    if (b.extended) return undefined;
    b.extended = true;
    b.plan.push(undefined);
  }
  // The header only lengthens a wait: a server that says 0 or 1 while it loads must not make the call give up sooner than the fixed waits.
  return Math.max(ra, b.plan[k] ?? 0);
}

/** The most of a 422 answer that is read, and the longest the read waits: the body only has to say whether the output limit was reached while thinking. */
const ERROR_BODY_MAX_BYTES = 64 * 1024;
const ERROR_BODY_WAIT_MS = 2000;

/**
 * Up to ERROR_BODY_MAX_BYTES of a response body, waiting at most ERROR_BODY_WAIT_MS; what was read before a stall, a reset or the limit is kept. Never throws.
 */
async function readErrorBody(r: Response): Promise<string> {
  const reader = r.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), ERROR_BODY_WAIT_MS);
  try {
    while (size < ERROR_BODY_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // a stall cut by the wait, or a reset: what was read counts
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, ERROR_BODY_MAX_BYTES));
}

/** Whether a 422 body names, as its error code, that the output limit was reached while the model was thinking (the code, not the words anywhere in the body). */
function outputLimitInThinking(body: string): boolean {
  try {
    const j = JSON.parse(body) as { error?: { code?: unknown } };
    return j?.error?.code === "output_limit_in_thinking";
  } catch {
    // a body cut off before its end: the code as a key and a value of its own
    return /"code"\s*:\s*"output_limit_in_thinking"/.test(body);
  }
}

const refused = (e: unknown) => /ECONNREFUSED|ConnectionRefused/.test(`${(e as { code?: string })?.code ?? ""} ${e instanceof Error ? e.message : String(e)}`);

// A 2xx from another server is not an answer. The first mismatch is the reason; this base is not retried.
function unexpectedHeader(headers: Headers, expect: Record<string, string> | undefined): string | undefined {
  if (!expect) return;
  for (const [name, want] of Object.entries(expect)) {
    const got = headers.get(name);
    // Only the header's name: an expected value can be config (a route URL with a credential), a received one is the server's.
    // A trailing * asks for a start: one of a family of names, whatever follows.
    const ok = want.endsWith("*") ? got !== null && got.startsWith(want.slice(0, -1)) && !got.slice(want.length - 1).includes(",") : got === want;
    if (!ok) return got === null ? `answer header ${name} missing` : `answer header ${name} did not match the expected value`;
  }
  return;
}

// Base URL (trimmed, with or without /v1 in any case) to the chat endpoint; a query string stays after the path.
export function chatUrl(base: string): string {
  const u = new URL(base.trim());
  u.pathname = `${u.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "")}/v1/chat/completions`;
  return u.toString();
}

// Plain http is only safe for a key when the request never leaves the machine.
export function keySafeUrl(url: string): boolean {
  const u = new URL(url);
  return u.protocol !== "http:" || loopbackHost(u.hostname);
}

/** keySafeUrl, and a .localhost name every address of which is loopback (loopbackName). */
export async function keySafeUrlResolved(url: string, lookup?: HostLookup): Promise<boolean> {
  const u = new URL(url);
  return u.protocol !== "http:" || loopbackName(u.hostname, lookup);
}

/** A promise, or "spent" once `ms` has passed first (no cap when ms is undefined). */
async function withinCap<T>(p: Promise<T>, ms: number | undefined): Promise<T | "spent"> {
  if (ms === undefined) return p;
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<"spent">((res) => (t = setTimeout(() => res("spent"), ms)))]);
  } finally {
    clearTimeout(t);
  }
}

// One tiny request per base, with the review's own cold-load retries. Only an outage holds a review: a refused connection, a
// timeout, or a 502/503/504 that outlasts the retries. Anything that answers (a 2xx, a 4xx, a wrong server, a base the key or
// headers may not be sent to) counts as reachable here, so review() runs and reports its own trouble.
async function probeOutage(cfg: OpenAIReviewerConfig): Promise<string | undefined> {
  const { key, problem } = readApiKey(cfg);
  if (problem) return `api key: ${problem}`;
  const hasHeaders = !!cfg.headers && Object.keys(cfg.headers).length > 0;
  const errors: string[] = [];
  for (const [i, base] of cfg.baseUrls.entries()) {
    let url: string;
    try {
      url = chatUrl(base);
      if ((key || hasHeaders) && !(await keySafeUrlResolved(url))) return undefined;
    } catch {
      return undefined;
    }
    const signal = AbortSignal.timeout(Math.min(cfg.timeoutMs ?? 900_000, 120_000));
    let down: string | undefined;
    const back = backoff(cfg);
    for (let k = 0; k < back.plan.length; k++) {
      let ra: string | null = null;
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...cfg.headers, ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model: cfg.model, max_tokens: 1, temperature: DEFAULT_TEMPERATURE, messages: [{ role: "user", content: "ok" }] }),
          signal,
          timeout: false,
          redirect: "manual",
        } as RequestInit);
        await r.body?.cancel().catch(() => {});
        if (![502, 503, 504].includes(r.status)) return undefined;
        down = String(r.status);
        if (r.status !== 503) break;
        ra = r.headers.get("retry-after");
      } catch (e) {
        const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        if (!refused(e) && !timedOut) return undefined;
        down = e instanceof Error ? e.message : String(e);
        if (!refused(e)) break;
      }
      const wait = nextWait(back, k, ra);
      if (wait === undefined) break;
      try {
        await sleep(wait, signal);
      } catch {
        break;
      }
    }
    errors.push(`${shownBase(base, i)}: ${scrub(down ?? "no response")}`);
  }
  return `reviewer ${cfg.name} not reachable: ${errors.join("; ")}`;
}

/**
 * One tiny request per base, sent the way a review is sent (same URL, key and headers, the review's own key-safety skips and
 * cold-load retries), max_tokens 1. Healthy when any base answers with a 2xx (or a 429: it is up, only busy). Else the
 * status each base gave: the HTTP status, "no worker eligible" when the answer's text says so, "unreachable" for a network
 * failure or timeout, "base skipped" for a base this adapter will not send the key to. Never throws: a hold stays a hold.
 */
export async function probeHealth(cfg: OpenAIReviewerConfig): Promise<{ model: string; status: string } | undefined> {
  const { key, problem } = readApiKey(cfg);
  if (problem) return { model: cfg.model, status: `api key: ${problem}` };
  const hasHeaders = !!cfg.headers && Object.keys(cfg.headers).length > 0;
  const seen: string[] = [];
  for (const base of cfg.baseUrls) {
    let status = "unreachable";
    try {
      const url = chatUrl(base);
      if (!/^https?:$/.test(new URL(url).protocol) || ((key || hasHeaders) && !(await keySafeUrlResolved(url)))) {
        seen.push("base skipped");
        continue;
      }
      const headers = new Headers({ "content-type": "application/json", ...cfg.headers, ...(key ? { authorization: `Bearer ${key}` } : {}) });
      const signal = AbortSignal.timeout(Math.min(cfg.timeoutMs ?? 900_000, 120_000));
      const back = backoff(cfg);
      for (let k = 0; k < back.plan.length; k++) {
        let retry = false;
        let ra: string | null = null;
        try {
          const r = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: cfg.model, max_tokens: 1, temperature: DEFAULT_TEMPERATURE, messages: [{ role: "user", content: "ok" }] }),
            signal,
            timeout: false,
            redirect: "manual",
          } as RequestInit);
          if (r.ok || r.status === 429) {
            await r.body?.cancel().catch(() => {});
            return undefined;
          }
          const text = (await r.text().catch(() => "")).slice(0, 2000);
          status = /no worker eligible/i.test(text) ? "no worker eligible" : String(r.status);
          retry = r.status === 503 && !/no worker eligible/i.test(text);
          if (retry) ra = r.headers.get("retry-after");
        } catch (e) {
          status = "unreachable";
          retry = refused(e);
        }
        const wait = retry ? nextWait(back, k, ra) : undefined;
        if (wait === undefined) break;
        await sleep(wait, signal).catch(() => undefined);
        if (signal.aborted) break;
      }
    } catch {
      status = "base skipped";
    }
    seen.push(status);
  }
  return { model: cfg.model, status: [...new Set(seen)].join(", ") || "no base configured" };
}

// Plain host[:port][/path] text, with nothing in it that could be a credential, a query or a fragment.
const PLAIN_BASE = /^[A-Za-z0-9.:[\]_-]+(?:\/[A-Za-z0-9._~/-]*)?$/;
/** A base as an error shows it: scheme://host[:port]/path when it parses with a host and its path holds no @ or %40 (a
 * password whose @ was written %40 can sit there); a plain host:port text as written; anything else only by its place in
 * the list, never its text. */
function shownBase(base: string, i: number): string {
  try {
    const u = new URL(base.trim());
    // A base with no scheme parses with its host as the scheme (localhost:8080 has protocol "localhost:"): only a URL with a host is rebuilt.
    if (u.host && !/@|%40/i.test(u.pathname)) return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {}
  return PLAIN_BASE.test(base.trim()) ? base.trim() : `base #${i + 1}`;
}

// A name the headers object refuses leaves served-by unknown; it never costs the answer.
function readServedBy(headers: Headers, name: string | undefined): string | undefined {
  if (!name) return undefined;
  try {
    return headers.get(name)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A reviewer behind an OpenAI-compatible chat endpoint, tried base by base. A base that gives no answer (a non-2xx or a
 * network failure) falls through to the next, except a 422 whose error code is output_limit_in_thinking (the model used its whole output limit while
 * thinking: the same prompt with the same limit ends the same way on the next base), which ends the call as a cut-off answer, not transient, with no retry; so does an APPROVE from a base without the expected header; any FLAG
 * from any base stands. A 2xx answer that cannot be read (not JSON, no choice or more than one, a refusal, content that
 * is not text or is empty, a body the peer breaks off, a finish_reason other than "stop", a tool call, a repeated JSON
 * key, a top-level error object, a role other than assistant, audio) ends the call: it
 * holds. A 2xx body our own deadline cuts ends the call too (it may have begun a FLAG) and is never retried: cut by the
 * caller's cap it is a capped error (the caller's budget stop), cut by the base's own timeout a non-transient one. A failed
 * call throws ReviewerError, transient only when every base tried failed with a 5xx or 408, a network error or a timeout
 * before a 2xx answer.
 */
/**
 * One kind for a call over several bases. It is one that the same request would meet again only when every base said such a thing:
 * a base that was down or failed some other way may answer next time, so its kind stands for the call.
 */
function kindOfAll(kinds: readonly ReviewerFailure[]): ReviewerFailure {
  const open = kinds.find((k) => k === "outage" || k === "other");
  if (open) return open;
  return kinds.find((k) => k === "cut-off" || k === "too-large") ?? kinds.find((k) => k === "timeout") ?? kinds[0] ?? "other";
}

/** Test seams: the .localhost name lookup, and the clock the caller's cap is measured on (monotonic by default). */
export function openaiReviewer(cfg: OpenAIReviewerConfig, deps: { lookup?: HostLookup; now?: () => number } = {}): Reviewer {
  const now = deps.now ?? (() => performance.now());
  checkReviewerName(cfg.name);
  cfg.baseUrls.forEach((b, i) => checkBaseUrl(b, i));
  checkExpectHeaders(cfg.expectHeaders);
  checkServedByHeader(cfg.servedByHeader);
  let served: string | undefined;
  let unverified = false;
  return {
    name: cfg.name,
    ready: () => probeOutage(cfg),
    health: () => probeHealth(cfg),
    lastServedBy: () => served,
    lastUnverified: () => unverified,
    async review(prompt, opts) {
      served = undefined;
      unverified = false;
      const { key, problem } = readApiKey(cfg);
      if (problem) throw new ReviewerError(`api key: ${problem}`);
      const errors: string[] = [];
      // The call's failure is transient only when every base failed in a way another try can get past: a 5xx or 408, or a
      // network error or timeout. Anything else on any base vetoes a retry: a bad base URL, a skipped base, a redirect,
      // another 4xx (429 too: its wait is not honored), a header mismatch, a body that is no JSON or not the chat shape,
      // no answer, an empty answer or a cut-off one, a 2xx body the peer breaks off (the same prompt at temperature 0 and
      // the same max_tokens fails the same way again, and a cut-off FLAG must stay a hold, not become another base's APPROVE
      // on the retry). A 2xx body cut by our own deadline is never retried either: a retry that met a 502 on that base
      // would fall through to another base's APPROVE. Cut by the caller's cap it stays capped (transient), which the caller
      // reads as its budget stop, never a retry; cut by the base's own timeout it is not transient.
      let transient = true;
      // Set when the caller's time cap (opts.timeoutMs) is what ended a base: its deadline fired, or none was left to try it.
      let capped = false;
      let at = 0; // the place in the list of the base being tried, for "base #i"
      // What each base's failure was, alongside `errors`: see kindOfAll.
      const kinds: ReviewerFailure[] = [];
      const fail = (base: string, why: string, again = false, kind: ReviewerFailure = "other") => {
        kinds.push(kind);
        errors.push(`${shownBase(base, at)}: ${scrub(why)}`);
        if (!again) transient = false;
      };
      // The caller's cap covers every base and every try in this call.
      const deadline = opts?.timeoutMs !== undefined ? now() + opts.timeoutMs : undefined;
      for (const [i, base] of cfg.baseUrls.entries()) {
        at = i;
        let url: string;
        try {
          // A base is taken with or without its /v1, as OpenAI clients take it.
          url = chatUrl(base);
        } catch (e) {
          fail(base, e instanceof Error ? e.message : String(e));
          continue;
        }
        // Fetch throws for a scheme it cannot send and for a header value it cannot carry, just as it does for a network
        // error: both are checked here, so what the network part below catches is the network.
        if (!/^https?:$/.test(new URL(url).protocol)) {
          fail(base, "skipped, not an http or https URL");
          continue;
        }
        let headers: Headers;
        try {
          headers = new Headers({ "content-type": "application/json", ...cfg.headers, ...(key ? { authorization: `Bearer ${key}` } : {}) });
        } catch {
          fail(base, "skipped, a configured header is not valid");
          continue;
        }
        let left = deadline === undefined ? undefined : deadline - now();
        if (left !== undefined && left <= 0) {
          capped = true;
          fail(base, "skipped, the call's time is spent", true);
          continue;
        }
        // The name lookup counts against the caller's cap too: a lookup that outlasts it ends the base as the cap would.
        const safe = key || (cfg.headers && Object.keys(cfg.headers).length) ? await withinCap(keySafeUrlResolved(url, deps.lookup), left) : true;
        left = deadline === undefined ? undefined : deadline - now();
        if (safe === "spent" || (left !== undefined && left <= 0)) {
          capped = true;
          fail(base, "skipped, the call's time is spent", true);
          continue;
        }
        if (key && !safe) {
          fail(base, `skipped, the ${keyLabel(cfg)} key is not sent over plain http to a non-loopback host (use https)`);
          continue;
        }
        // Configured headers often carry a credential too (an api-key header), so they follow the same rule.
        if (cfg.headers && Object.keys(cfg.headers).length && !safe) {
          fail(base, "skipped, the configured headers are not sent over plain http to a non-loopback host (use https)");
          continue;
        }
        // The network part: only a failure here is transient.
        let r: Response | undefined;
        let said = "";
        // The base's last answer was a 503 or a refused connection: it is down, also when our deadline ends the retries.
        let down = false;
        // One deadline for this base, retries included; a fallback base gets its own. The caller's cap, when it is the shorter.
        const own = cfg.timeoutMs ?? 900_000;
        // Rounded up: the timer truncates a fraction and could fire before the deadline.
        const signal = AbortSignal.timeout(Math.ceil(Math.min(own, left ?? Infinity)));
        try {
          const send = () => fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: cfg.model,
              max_tokens: cfg.maxTokens ?? DEFAULT_MAX_TOKENS,
              temperature: DEFAULT_TEMPERATURE,
              messages: [{ role: "user", content: prompt }],
              ...cfg.extraBody,
            }),
            signal,
            // Bun's fetch has its own 300 s default; slow local models need the signal alone.
            timeout: false,
            // keySafeUrl vets this URL only: a followed redirect would carry the key, or a credential in the
            // configured headers, on to wherever it points. Never followed, keyed or not.
            redirect: "manual",
          } as RequestInit);
          const back = backoff(cfg);
          for (let k = 0; k < back.plan.length; k++) {
            let wait: number | undefined;
            try {
              r = await send();
              down = r.status === 503;
              if (!down) break;
              wait = nextWait(back, k, r.headers.get("retry-after"));
              if (wait !== undefined) await r.body?.cancel().catch(() => {});
            } catch (e) {
              wait = nextWait(back, k, null);
              if (!refused(e) || wait === undefined) throw e;
              down = true;
            }
            if (wait === undefined) break;
            // A deadline that fired while the 503's body was being canceled ends the base now, not after the backoff.
            if (signal.aborted) throw signal.reason;
            await sleep(wait, signal);
          }
          if (!r) throw new Error("no response");
          // The body of a 422 is read, a little (it may name the output limit, as its error code); any other error answer's body is dropped.
          if (r.status === 422) said = await readErrorBody(r);
          else if (!r.ok) await r.body?.cancel().catch(() => {});
        } catch (e) {
          if (signal.aborted && left !== undefined && left < own) capped = true;
          fail(base, e instanceof Error ? e.message : String(e), true, signal.aborted && !down ? "timeout" : "outage");
          continue;
        }
        if (r.status >= 300 && r.status < 400) {
          fail(base, `redirect (${r.status}) not followed, the key and headers go only to the configured URL`);
          continue;
        }
        if (!r.ok) {
          // A 422 that names the output limit reached while thinking is a cut-off answer: the same prompt with the same limit would end the same way on the
          // next base, so the call ends here (a hold), with no retry.
          if (r.status === 422 && outputLimitInThinking(said)) {
            fail(base, `answer cut off: the output limit (max_tokens ${cfg.maxTokens ?? DEFAULT_MAX_TOKENS}) was reached while the model was thinking (422 output_limit_in_thinking)`, false, "cut-off");
            break;
          }
          fail(base, String(r.status), r.status >= 500 || r.status === 408, r.status === 413 || r.status === 422 ? "too-large" : r.status >= 500 || r.status === 408 ? "outage" : "other");
          continue;
        }
        // A response without the expected header is no verdict this reviewer vouches for, but its body is still read: a FLAG
        // in it stands (a hold costs nothing), only its APPROVE is refused.
        const mismatch = unexpectedHeader(r.headers, cfg.expectHeaders);
        const why = (s: string) => mismatch ?? s;
        // From here the base answered with a 2xx. An answer it gave that cannot be read ends the call (a hold): the model may
        // have said FLAG in a shape this adapter does not read, and another base's APPROVE must not replace it. Only a base
        // that gave no answer at all (a non-2xx, a network failure) falls through to the next.
        // A body the peer breaks off after the 200 may have held a FLAG cut off in transit: a hold, never a retry or the next
        // base. One our own deadline cut ends the call as well, since its first bytes may have been a FLAG, and is not retried:
        // capped when the caller's cap fired (the caller's budget stop), else not transient.
        let raw: string;
        try {
          raw = await r.text();
        } catch (e) {
          const m = e instanceof Error ? e.message : String(e);
          if (signal.aborted) {
            const byCap = left !== undefined && left < own;
            if (byCap) capped = true;
            fail(base, m, byCap, "timeout");
            break;
          }
          fail(base, why(`the answer's body broke off: ${m}`), false, "outage");
          break;
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          fail(base, why("the response is not JSON"));
          break;
        }
        // A repeated key reads one way here and maybe another elsewhere: not one answer.
        if (hasDuplicateKey(raw)) {
          fail(base, why("the response repeats a JSON key"));
          break;
        }
        // An error object beside the choices: the server says the answer failed. Its text is the server's, never shown.
        const topError = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
        if (topError !== undefined && topError !== null) {
          fail(base, why("the response holds an error object"));
          break;
        }
        const choices = body && typeof body === "object" ? (body as { choices?: unknown }).choices : undefined;
        if (Array.isArray(choices) && choices.length > 1) {
          fail(base, why(`more than one answer in the response (${choices.length} choices)`));
          break;
        }
        const choice = Array.isArray(choices) && choices[0] && typeof choices[0] === "object" ? (choices[0] as { message?: unknown; finish_reason?: unknown; error?: unknown }) : undefined;
        // An error the server put on the choice or its message says the same as one at the top level.
        const inner = choice?.message && typeof choice.message === "object" ? (choice.message as { error?: unknown }).error : undefined;
        if ((choice?.error !== undefined && choice.error !== null) || (inner !== undefined && inner !== null)) {
          fail(base, why("the response holds an error object"));
          break;
        }
        // Only an answer that ended on its own (finish_reason "stop", or none given) is a verdict. A cut-off answer can start
        // APPROVE and lose the FLAG that followed, and a tool call can carry the verdict outside the text. It is checked
        // before the answer's shape, so the error says why the answer stopped.
        const end = choice?.finish_reason;
        if (end !== undefined && end !== null && end !== "stop") {
          const stop =
            end === "length" ? `answer truncated at max_tokens (${cfg.maxTokens ?? DEFAULT_MAX_TOKENS})`
            : end === "content_filter" ? "answer stopped by a content filter"
            : end === "tool_calls" || end === "function_call" ? `answer ended in a tool call (${end})`
            : typeof end === "string" && /^[a-z_]{1,32}$/.test(end) ? `answer ended with finish_reason ${end}`
            : "answer ended with an unknown finish_reason";
          fail(base, `${mismatch ? `${mismatch}; ` : ""}${stop}`, false, end === "length" ? "cut-off" : "other");
          break;
        }
        const message = choice?.message && typeof choice.message === "object" ? (choice.message as { content?: unknown; refusal?: unknown; tool_calls?: unknown; function_call?: unknown; role?: unknown; audio?: unknown }) : undefined;
        if (!choice || !message) {
          fail(base, why("no answer in the response"));
          break;
        }
        // Any refusal holds but a blank string (one beside a normal answer is no refusal): an object is a refusal too.
        if (message.refusal !== undefined && message.refusal !== null && !(typeof message.refusal === "string" && message.refusal.trim() === "")) {
          fail(base, why("the model refused to answer"));
          break;
        }
        // An empty tool_calls list is no call (some servers always send one); any function_call that is not null is one.
        const tools = message.tool_calls;
        const calls = Array.isArray(tools) ? tools.length > 0 : tools !== undefined && tools !== null;
        if (calls || (message.function_call !== undefined && message.function_call !== null)) {
          fail(base, why("the answer calls a tool"));
          break;
        }
        // Only the assistant's text is the answer; a message from another role, or one that also carries audio (whose
        // transcript could say something else), is not. A role given as null (or any non-string) names no assistant: refused.
        if (message.role !== undefined && message.role !== "assistant") {
          fail(base, why("the answer's role is not assistant"));
          break;
        }
        if (message.audio !== undefined && message.audio !== null) {
          fail(base, why("the answer carries audio"));
          break;
        }
        if (message.content !== undefined && message.content !== null && typeof message.content !== "string") {
          fail(base, why("the answer is not text"));
          break;
        }
        // A thinking model may put its reasoning ahead of the answer; line 1 must be the verdict.
        const text = (message.content ?? "").replace(/^\s*<think>[\s\S]*?<\/think>\s*/, "");
        if (!text.trim()) {
          fail(base, why("empty answer"), false, mismatch ? "other" : "empty");
          break;
        }
        if (mismatch && parseVerdict(text) !== "FLAG") {
          fail(base, mismatch);
          continue;
        }
        served = readServedBy(r.headers, cfg.servedByHeader);
        unverified = !!mismatch;
        return text;
      }
      const again = transient && errors.length > 0;
      throw new ReviewerError(`reviewer ${cfg.name} failed: ${errors.join("; ")}`, again, again && capped, kindOfAll(kinds));
    },
  };
}
