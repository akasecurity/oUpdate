// OUP-914: the rules of `oupdate web` (web/server.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleWeb, loadAssets, parseWebArgs, serveWeb, webMain, WEB_PORT, WEB_USAGE } from "../../src/web/server.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-web-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const TEXT = '{\n  "format": "oupdate.status",\n  "version": 1\n}\n';
writeFileSync(join(root, "status.json"), TEXT);
const assets = loadAssets();
const ask = (path: string, init: { host?: string | null; method?: string; dir?: string; port?: number } = {}) => {
  const host = init.host === undefined ? "127.0.0.1:8914" : init.host;
  const req = new Request(`http://127.0.0.1:8914${path}`, { method: init.method ?? "GET", headers: host === null ? {} : { host } });
  return handleWeb(req, { dir: init.dir ?? root, port: init.port ?? 8914, assets });
};

describe("what is served", () => {
  test("the status route answers the file's text as it is", async () => {
    const res = ask("/status.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.text()).toBe(TEXT);
  });
  test("no status file is a 404", () => {
    expect(ask("/status.json", { dir: join(root, "none") }).status).toBe(404);
  });
  test("the page's files, and nothing else", () => {
    for (const path of ["/", "/style.css", "/app.js", "/view.js", "/render.js"]) expect([path, ask(path).status]).toEqual([path, 200]);
    for (const path of ["/index.html", "/view.d.ts", "/server.ts", "/..%2fserver.ts", "/status"]) expect([path, ask(path).status]).toEqual([path, 404]);
  });
  test("the two typefaces are served whole, and the policy lets the page load them", async () => {
    for (const name of ["HankenGrotesk-VF.ttf", "PublicSans-VF.ttf"]) {
      const res = ask(`/${name}`);
      expect([name, res.status, res.headers.get("content-type")]).toEqual([name, 200, "font/ttf"]);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(readFileSync(new URL(`../../src/web/page/${name}`, import.meta.url))));
      expect(res.headers.get("content-security-policy")).toContain("font-src 'self'");
    }
  });
  test("only GET", () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) expect([method, ask("/status.json", { method }).status]).toEqual([method, 405]);
  });
});

describe("who is answered", () => {
  test("a Host header that does not name this server is refused, on every path", async () => {
    for (const host of [null, "evil.example:8914", "evil.example", "127.0.0.1:80", "127.0.0.1", "127.0.0.1.evil.example:8914", "[::1]:8914", "0.0.0.0:8914"]) {
      const res = ask("/status.json", { host });
      expect([host, res.status]).toEqual([host, 421]);
      expect(await res.text()).not.toContain("oupdate.status");
    }
    expect(ask("/", { host: "evil.example:8914" }).status).toBe(421);
    expect(ask("/", { host: "localhost:8914" }).status).toBe(200);
  });
  test("without a port only when the port is 80", () => {
    expect(ask("/", { host: "localhost", port: 80 }).status).toBe(200);
    expect(ask("/", { host: "localhost" }).status).toBe(421);
  });
  test("every answer has the strict headers and no CORS header", () => {
    for (const res of [ask("/"), ask("/status.json"), ask("/nope"), ask("/", { method: "OPTIONS" }), ask("/", { host: "evil.example" })]) {
      const csp = res.headers.get("content-security-policy")!;
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self';");
      expect(csp).not.toContain("unsafe");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect([...res.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
    }
  });
  test("the page has no inline script or style", () => {
    const html = assets.get("/")!.body as string;
    expect(html.match(/<script\b[^>]*>/g)).toEqual(['<script type="module" src="app.js">']);
    expect(html).not.toMatch(/<style|\sstyle=|\son\w+=/i);
  });
  test("listens on 127.0.0.1 only and checks the port it really has", async () => {
    const server = serveWeb({ port: 0, dir: root });
    try {
      expect(server.hostname).toBe("127.0.0.1");
      const url = `http://127.0.0.1:${server.port}/status.json`;
      expect(await (await fetch(url)).text()).toBe(TEXT);
      expect((await fetch(url, { headers: { host: "evil.example" } })).status).toBe(421);
    } finally {
      await server.stop(true);
    }
  });
});

describe("arguments", () => {
  test("--port N or nothing", () => {
    expect(parseWebArgs([])).toBe(WEB_PORT);
    expect(parseWebArgs(["--port", "65535"])).toBe(65535);
    for (const argv of [["--port"], ["--port", "65536"], ["--port", "-1"], ["--port", "1e3"], ["--host", "0.0.0.0"], ["--port", "1", "x"]]) expect([argv, parseWebArgs(argv)]).toEqual([argv, undefined]);
  });
  test("bad arguments and a system without a status file do not start a server", async () => {
    const said: string[] = [];
    const d = { dir: root as string | undefined, out: (l: string) => said.push(l), err: (l: string) => said.push(l) };
    expect(await webMain(["--bind"], d)).toBe(2);
    expect(said).toEqual([WEB_USAGE]);
    expect(await webMain([], { ...d, dir: undefined })).toBe(1);
  });
});

test("a second process cannot take the port and share the requests", () => {
  const mine = serveWeb({ port: 0, dir: import.meta.dir });
  try {
    const url = new URL("../../src/web/server.ts", import.meta.url).href;
    const child = Bun.spawnSync([process.execPath, "-e", `import { serveWeb } from "${url}"; try { serveWeb({ port: ${mine.port}, dir: "." }).stop(true); console.log("started"); } catch { console.log("refused"); }`]);
    expect(child.stdout.toString().trim()).toBe("refused");
  } finally {
    mine.stop(true);
  }
});
