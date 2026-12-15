// Where a reviewer's key comes from (OUP-577): the environment, a Keychain item, or a key file; never the config, never a command line.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { keychainArgv, MAX_KEY_BYTES, readApiKey, SECURITY } from "../src/adapters/reviewer/key.ts";
import { openaiReviewer } from "../src/adapters/reviewer/openai.ts";
import { validateReviewerSpec } from "../src/adapters/reviewer/spec.ts";
import { reviewerFingerprint } from "../src/verdict-store.ts";

const base = { type: "openai", name: "local", baseUrls: ["http://127.0.0.1:8080/v1"], model: "m" };
const KC = { service: "example-service", account: "example-user" };

describe("the Keychain source", () => {
  test("asks `security find-generic-password` with the service and account and -w, the key on stdout, none of it on argv", () => {
    // Fails on: keychainArgv (key.ts): the key must come from stdout (-w without a value), never be passed as an argument.
    const seen: string[][] = [];
    const r = readApiKey({ apiKeyKeychain: KC }, { run: (argv) => (seen.push(argv), { code: 0, out: "k-example\n" }) });
    expect(r).toEqual({ key: "k-example" });
    expect(seen).toEqual([[SECURITY, "find-generic-password", "-s", "example-service", "-a", "example-user", "-w"]]);
    expect(keychainArgv(KC).at(-1)).toBe("-w");
  });
  test("a missing item or a locked keychain (a non-zero exit) is a problem with a reason, never an empty key", () => {
    // Fails on: the code test in readApiKey: a failed lookup was read as a key (its empty stdout).
    const r = readApiKey({ apiKeyKeychain: KC }, { run: () => ({ code: 152, out: "" }) });
    expect(r.key).toBeUndefined();
    expect(r.problem).toContain("exit 152");
    expect(r.problem).toContain("example-service");
    expect(r.problem).not.toContain("example-user");
  });
  test("exit 44 is `missing` (the only case setup may add an item for); other exits are not", () => {
    // Fails on: the code 44 branch of readApiKey (key.ts).
    expect(readApiKey({ apiKeyKeychain: KC }, { run: () => ({ code: 44, out: "" }) })).toMatchObject({ missing: true });
    for (const code of [36, 128, 152]) expect(readApiKey({ apiKeyKeychain: KC }, { run: () => ({ code, out: "" }) }).missing).toBeUndefined();
  });
  test("a value of more than one line is a problem, not a bearer", () => {
    expect(readApiKey({ apiKeyKeychain: KC }, { run: () => ({ code: 0, out: "a\nb\n" }) }).problem).toContain("more than one line");
  });
  test("an empty item is a problem", () => {
    expect(readApiKey({ apiKeyKeychain: KC }, { run: () => ({ code: 0, out: "\n" }) }).problem).toContain("is empty");
  });
});

describe("the key file source", () => {
  const withFile = (mode: number, text: string, fn: (path: string, dir: string) => void) => {
    const dir = mkdtempSync(`${tmpdir()}/oup-key-`);
    try {
      writeFileSync(`${dir}/key`, text);
      chmodSync(`${dir}/key`, mode);
      fn(`${dir}/key`, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test("a mode 600 file of the user gives its first line without the newline", () => {
    withFile(0o600, "k-example\n", (p) => expect(readApiKey({ apiKeyFile: p })).toEqual({ key: "k-example" }));
  });
  test("a file others can read is refused with the mode, and its text is never returned", () => {
    // Fails on: the `mode & 0o077` test in readApiKey: a world-readable key file was used.
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      withFile(mode, "k-example\n", (p) => {
        const r = readApiKey({ apiKeyFile: p });
        expect(r.key).toBeUndefined();
        expect(r.problem).toContain(`mode ${mode.toString(8)}`);
      });
    }
  });
  test("a link is not followed, a folder is not a key file, another owner is refused, an oversized file is refused, an empty one is empty", () => {
    withFile(0o600, "k-example\n", (p, dir) => {
      symlinkSync(p, `${dir}/link`);
      expect(readApiKey({ apiKeyFile: `${dir}/link` }).problem).toContain("not a regular file");
      expect(readApiKey({ apiKeyFile: dir }).problem).toContain("not a regular file");
      expect(readApiKey({ apiKeyFile: p }, { uid: (process.getuid?.() ?? 0) + 1 }).problem).toContain("another user");
      expect(readApiKey({ apiKeyFile: `${dir}/missing` }).problem).toContain("cannot be read");
    });
    withFile(0o600, "x".repeat(MAX_KEY_BYTES + 1), (p) => expect(readApiKey({ apiKeyFile: p }).problem).toContain("over"));
    withFile(0o600, "\n", (p) => expect(readApiKey({ apiKeyFile: p }).problem).toContain("empty"));
    withFile(0o600, "a\nb\n", (p) => expect(readApiKey({ apiKeyFile: p }).problem).toContain("more than one line"));
  });
});

describe("the environment source and no source", () => {
  test("apiKeyEnv reads the variable; an unset variable or no source is no key and no problem", () => {
    expect(readApiKey({ apiKeyEnv: "EXAMPLE_KEY" }, { env: { EXAMPLE_KEY: "k-example" } })).toEqual({ key: "k-example" });
    expect(readApiKey({ apiKeyEnv: "EXAMPLE_KEY" }, { env: {} })).toEqual({ key: undefined });
    expect(readApiKey({})).toEqual({});
  });
});

describe("the spec", () => {
  test("the new keys are accepted, and each is refused beside another key source", () => {
    // Fails on: checkKeySources (spec.ts).
    expect(validateReviewerSpec({ ...base, apiKeyKeychain: KC })).toMatchObject({ apiKeyKeychain: KC });
    expect(validateReviewerSpec({ ...base, apiKeyFile: "/srv/keys/reviewer" })).toMatchObject({ apiKeyFile: "/srv/keys/reviewer" });
    for (const pair of [{ apiKeyEnv: "X", apiKeyFile: "/srv/k" }, { apiKeyEnv: "X", apiKeyKeychain: KC }, { apiKeyKeychain: KC, apiKeyFile: "/srv/k" }]) {
      expect(() => validateReviewerSpec({ ...base, ...pair })).toThrow(/are both set; use one key source/);
    }
  });
  test("a Keychain item must be exactly {service, account} of plain strings; a key file an absolute path", () => {
    for (const bad of [{ service: "s" }, { service: "s", account: "a", extra: 1 }, { service: "", account: "a" }, { service: "s", account: "a\nb" }, { service: 1, account: "a" }, "s", ["s", "a"]]) {
      expect(() => validateReviewerSpec({ ...base, apiKeyKeychain: bad }), JSON.stringify(bad)).toThrow(/apiKeyKeychain must be/);
    }
    for (const bad of ["relative/key", "", "/srv/a\u0000b", 5]) expect(() => validateReviewerSpec({ ...base, apiKeyFile: bad }), String(bad)).toThrow(/apiKeyFile must be an absolute path/);
  });
  test("the key source is local, not part of what a verdict was made with", () => {
    // Fails on: LOCAL_ONLY in verdict-store.ts: the same model read through a Keychain item and through a key file split the store.
    const a = reviewerFingerprint(validateReviewerSpec({ ...base, apiKeyKeychain: KC }));
    expect(a).toBe(reviewerFingerprint(validateReviewerSpec({ ...base, apiKeyFile: "/srv/k" })));
    expect(a).toBe(reviewerFingerprint(validateReviewerSpec({ ...base, apiKeyEnv: "X" })));
  });
});

describe("the reviewer sends the key it read, and never sends without one it was told to read", () => {
  const serve = () => {
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("authorization"));
        return Response.json({ choices: [{ message: { role: "assistant", content: "APPROVE" }, finish_reason: "stop" }] });
      },
    });
    return { seen, server, url: `http://127.0.0.1:${server.port}/v1` };
  };
  test("a key file's key goes out as the bearer; a file others can read stops the call before any request", async () => {
    // Fails on: the readApiKey call in review() (openai.ts): the call went out with no key, or with a key from a file anyone could read.
    const { seen, server, url } = serve();
    const dir = mkdtempSync(`${tmpdir()}/oup-key-`);
    try {
      writeFileSync(`${dir}/key`, "k-example\n");
      chmodSync(`${dir}/key`, 0o600);
      const ok = openaiReviewer({ name: "local", baseUrls: [url], model: "m", apiKeyFile: `${dir}/key` });
      expect(await ok.review("hello")).toBe("APPROVE");
      expect(seen).toEqual(["Bearer k-example"]);
      chmodSync(`${dir}/key`, 0o644);
      await expect(ok.review("hello")).rejects.toThrow(/api key: the key file is readable by others/);
      expect(seen.length).toBe(1);
      expect(await ok.ready!()).toMatch(/^api key: /);
      expect((await ok.health!())?.status).toMatch(/^api key: /);
      expect(seen.length).toBe(1);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
