// OUP-914: `oupdate web`, the read-only page of this computer. Listens on 127.0.0.1 only and answers GET for the files
// of page/ and for one JSON route, the text `status --json` prints. There is no login: any local account can reach the
// port (the status file is readable by every local account anyway). Another web page or host must not: the Host header
// has to name this server (DNS rebinding), no CORS header is ever sent, and the page runs no inline script.

import { readFileSync } from "node:fs";
import { readStatusText } from "../apply/status.ts";

export const WEB_HOST = "127.0.0.1";
export const WEB_PORT = 8914;
export const WEB_USAGE = "usage: oupdate web [--port N]";

const JS = "text/javascript; charset=utf-8";
const TTF = "font/ttf";
/** The only files served, by exact path: nothing from a request ever becomes a file name. */
const FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: JS },
  "/view.js": { file: "view.js", type: JS },
  "/render.js": { file: "render.js", type: JS },
  "/HankenGrotesk-VF.ttf": { file: "HankenGrotesk-VF.ttf", type: TTF },
  "/PublicSans-VF.ttf": { file: "PublicSans-VF.ttf", type: TTF },
};
export const STATUS_ROUTE = "/status.json";

export const WEB_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export type Assets = ReadonlyMap<string, { body: string | Uint8Array<ArrayBuffer>; type: string }>;
export const loadAssets = (): Assets =>
  new Map(Object.entries(FILES).map(([path, f]) => {
    const url = new URL(`./page/${f.file}`, import.meta.url);
    return [path, { body: f.type === TTF ? new Uint8Array(readFileSync(url)) : readFileSync(url, "utf8"), type: f.type }];
  }));

const answer = (status: number, body: string | Uint8Array<ArrayBuffer>, type = "text/plain; charset=utf-8", more: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...WEB_HEADERS, "content-type": type, ...more } });

/** Whether the Host header names this server. A browser leaves the port out only when it is 80. */
export function ownHost(host: string | null, port: number): boolean {
  return [WEB_HOST, "localhost"].some((name) => host === `${name}:${port}` || (port === 80 && host === name));
}

export function handleWeb(req: Request, o: { port: number; dir: string; assets: Assets }): Response {
  if (!ownHost(req.headers.get("host"), o.port)) return answer(421, "this server answers only to 127.0.0.1 and localhost\n");
  if (req.method !== "GET") return answer(405, "read only\n", undefined, { allow: "GET" });
  const path = new URL(req.url).pathname;
  if (path === STATUS_ROUTE) {
    const text = readStatusText(o.dir);
    const type = "application/json; charset=utf-8";
    return text === undefined ? answer(404, '{"error":"no readable status file"}\n', type) : answer(200, text, type);
  }
  const asset = o.assets.get(path);
  return asset ? answer(200, asset.body, asset.type) : answer(404, "not found\n");
}

export function serveWeb(o: { port: number; dir: string }) {
  const assets = loadAssets();
  const server = Bun.serve({
    hostname: WEB_HOST,
    port: o.port,
    development: false,
    // Without this a second process can bind the same port, and either one may answer.
    reusePort: false,
    fetch: (req, srv) => handleWeb(req, { port: srv.port!, dir: o.dir, assets }),
    error: () => answer(500, "error\n"),
  });
  return server;
}

/** The port asked for; undefined when the arguments are not `[--port N]` with N from 0 (any free port) to 65535. */
export function parseWebArgs(argv: string[]): number | undefined {
  if (argv.length === 0) return WEB_PORT;
  const [flag, value] = argv;
  if (argv.length !== 2 || flag !== "--port" || !/^\d{1,5}$/.test(value!)) return undefined;
  const port = Number(value);
  return port <= 65535 ? port : undefined;
}

/** `oupdate web`: returns an exit code when it cannot start; otherwise serves until the process is stopped. */
export async function webMain(argv: string[], d: { dir: string | undefined; out: (text: string) => void; err: (text: string) => void }): Promise<number> {
  const port = parseWebArgs(argv);
  if (port === undefined) {
    d.err(WEB_USAGE);
    return 2;
  }
  if (d.dir === undefined) {
    d.err("oupdate web: there is no status file on this system yet (macOS only)");
    return 1;
  }
  let server: ReturnType<typeof serveWeb>;
  try {
    server = serveWeb({ port, dir: d.dir });
  } catch (e) {
    d.err(`oupdate web: cannot listen on ${WEB_HOST}:${port}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  d.out(`oupdate web: http://${WEB_HOST}:${server.port}/ (read only; any account on this computer can open it; stop with Ctrl-C)`);
  return await new Promise<never>(() => {});
}
