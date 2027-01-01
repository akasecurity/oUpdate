// The host apply's config (slice 7): defaults, and every mistake an error.
import { describe, expect, test } from "bun:test";
import { DEFAULTS, parseApplyConfig } from "../../src/apply/config.ts";

const cfg = (apply: Record<string, unknown>) => JSON.stringify({ apply });
const SVC = { name: "svc", waiter: "/srv.test/w.sh", holdFile: "/srv.test/h", quarantineFile: "/srv.test/q", outcomeFile: "/srv.test/o", restartLog: "/srv.test/r.log" };

describe("parseApplyConfig", () => {
  test("defaults: only stateDir is required; the host falls back", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta");
    expect(c).toMatchObject({
      host: "hosta", stateDir: "/state.test", brew: "brew", npm: "npm", lsof: DEFAULTS.lsof, officialTaps: DEFAULTS.officialTaps,
      typeBTaps: [], pinRoots: [], caskExclude: [], inPlaceCasks: [], heldByDesign: [], stuckAfter: 3, deferred: [], timeoutMs: DEFAULTS.timeoutMs,
    });
    expect(c.reviewer).toBeUndefined();
    expect(c.notify).toBeUndefined();
    expect(c.claudeCode).toBeUndefined();
  });
  test("bun: \"bun\" by default, a path from the file, null to skip the bun globals lane", () => {
    // Fails on: the bun key in parseApplyConfig (config.ts): the key was refused as unknown or its default was wrong.
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").bun).toBe("bun");
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", bun: "/opt.test/bin/bun" }), "hosta").bun).toBe("/opt.test/bin/bun");
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", bun: null }), "hosta").bun).toBeNull();
  });
  test("heldByDesign is read from the file", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", heldByDesign: ["example/tap/head-tool"] }), "hosta").heldByDesign).toEqual(["example/tap/head-tool"]);
  });
  test("npmNewDependencyDays: 7 by default, 0 means no wait, a bad value is the default and says so", () => {
    // Fails on: the npmNewDependencyDays key in parseApplyConfig (config.ts): the key was refused as unknown, or a bad value became no wait.
    const at = (v: unknown) => parseApplyConfig(cfg({ stateDir: "/state.test", npmNewDependencyDays: v }), "hosta");
    const none = parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta");
    expect(none.npmNewDependencyDays).toBe(7);
    expect(none.npmNewDependencyDaysNote).toBeUndefined();
    expect(at(0).npmNewDependencyDays).toBe(0);
    expect(at(0).npmNewDependencyDaysNote).toBeUndefined();
    expect(at(30).npmNewDependencyDays).toBe(30);
    for (const bad of [-1, 1.5, "7", null, true, [7], {}, Number.NaN, 4e9]) {
      const c = at(bad);
      expect(c.npmNewDependencyDays).toBe(7);
      expect(c.npmNewDependencyDaysNote).toMatch(/apply\.npmNewDependencyDays must be a whole number of days from 0 to 36500: using the default 7/);
    }
  });
  test("upgradeTimeoutMs: 20 minutes by default, set from the file", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").upgradeTimeoutMs).toBe(1200000);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", upgradeTimeoutMs: 1234 }), "hosta").upgradeTimeoutMs).toBe(1234);
  });
  test("reviewBudgetMs: unset by default, set from the file, a zero an error", () => {
    expect("reviewBudgetMs" in parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta")).toBe(false);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", reviewBudgetMs: 4321 }), "hosta").reviewBudgetMs).toBe(4321);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", reviewBudgetMs: 0 }), "hosta")).toThrow(/reviewBudgetMs must be a positive integer/);
  });
  test("claudePlugins: absent by default; profiles required; review true by default; a claude binary required; bad values an error", () => {
    // Fails on: the claudePlugins block in parseApplyConfig (config.ts): the key was refused as unknown or its defaults were wrong.
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").claudePlugins).toBeUndefined();
    const ok = (c: unknown, extra: Record<string, unknown> = { claudeCode: "/bin.test/claude" }) => parseApplyConfig(cfg({ stateDir: "/state.test", ...extra, claudePlugins: c }), "hosta").claudePlugins;
    expect(ok({ profiles: ["~/.claude", "/srv.test/p"] })).toEqual({ profiles: ["~/.claude", "/srv.test/p"], ownOwners: [], review: true });
    expect(ok({ profiles: ["/p"], ownOwners: ["example-owner"], review: false, claude: "/bin.test/c" }, {})).toEqual({ profiles: ["/p"], ownOwners: ["example-owner"], review: false, claude: "/bin.test/c" });
    const bad = (c: unknown, extra: Record<string, unknown> = { claudeCode: "/bin.test/claude" }) => () => ok(c, extra);
    expect(bad({ profiles: ["/p"] }, {})).toThrow("apply.claudePlugins.claude is required when apply.claudeCode is not set");
    expect(bad({})).toThrow("apply.claudePlugins.profiles is required");
    expect(bad({ profiles: ["relative"] })).toThrow("apply.claudePlugins.profiles[0] must be an absolute path or start with ~/");
    expect(bad({ profiles: ["/p"], ownOwners: ["a/b"] })).toThrow("apply.claudePlugins.ownOwners must be GitHub owner names");
    expect(bad({ profiles: ["/p"], review: "yes" })).toThrow("apply.claudePlugins.review must be true or false");
    expect(bad({ profiles: ["/p"], extra: 1 })).toThrow("apply.claudePlugins: unknown key extra");
  });

  test("models: absent by default (no lane, no network); dirs absolute or ~/; sources are folder to <org>/<model>; one key source; bad values an error", () => {
    // Fails on: the models block in parseApplyConfig (config.ts): the key was refused as unknown, or a bad value was taken.
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").models).toBeUndefined();
    const ok = (m: unknown) => parseApplyConfig(cfg({ stateDir: "/state.test", models: m }), "hosta").models;
    expect(ok({ dirs: ["/srv.test/models", "~/models"], sources: { "hand/copy": "org-x/copy" }, apiKeyEnv: "HUB_TOKEN_TEST" })).toEqual({ dirs: ["/srv.test/models", "~/models"], sources: { "hand/copy": "org-x/copy" }, apiKeyEnv: "HUB_TOKEN_TEST" });
    expect(ok({})).toEqual({ dirs: [], sources: {} });
    const bad = (m: unknown) => () => ok(m);
    expect(bad({ dirs: ["relative"] })).toThrow("apply.models.dirs[0] must be an absolute path or start with ~/");
    expect(bad({ dirs: ["/m"], sources: { a: "not a repo" } })).toThrow("apply.models.sources");
    expect(bad({ dirs: ["/m"], apiKeyEnv: "A", apiKeyFile: "/k" })).toThrow("are both set; use one key source");
    expect(bad({ dirs: ["/m"], extra: 1 })).toThrow("apply.models: unknown key extra");
    expect(bad("x")).toThrow("apply.models must be an object");
    expect(bad({ dirs: "/m" })).toThrow("apply.models.dirs");
    expect(bad({ dirs: [1] })).toThrow("apply.models.dirs");
    expect(bad({ dirs: ["/m"], sources: ["a"] })).toThrow("apply.models.sources must be an object");
    expect(bad({ dirs: ["/m"], apiKeyEnv: "bad name" })).toThrow("apply.models.apiKeyEnv must be an environment variable name");
    expect(bad({ dirs: ["/m"], apiKeyKeychain: { service: "s" } })).toThrow("apply.models.apiKeyKeychain must be {service, account}");
    expect(bad({ dirs: ["/m"], apiKeyFile: "rel" })).toThrow("apply.models.apiKeyFile must be an absolute path");
    // A whole-path sources key may start with ~/ (expanded like a dirs entry when the step runs).
    expect(ok({ dirs: ["~/m"], sources: { "~/m/x": "o/x" } })?.sources).toEqual({ "~/m/x": "o/x" });
    // Two sources keys that become one folder once trailing slashes are stripped (model-notices strips them) may not name two repos: the later would silently answer for the other (OUP-703).
    expect(bad({ dirs: ["/m"], sources: { "hand/copy": "org-x/right", "hand/copy/": "org-y/old" } })).toThrow("name one folder");
    expect(bad({ dirs: ["/m"], sources: { "x": "o/a", "x//": "o/b" } })).toThrow("name one folder");
    // The same repo under two spellings says one thing: it loads.
    expect(ok({ dirs: ["/m"], sources: { x: "o/a", "x/": "o/a" } })?.sources).toEqual({ x: "o/a", "x/": "o/a" });
  });

  test("claudePlugins.ownDirs: own directory marketplaces, absolute or ~/ paths; absent when not given", () => {
    // Fails on: the ownDirs read in the claudePlugins block (config.ts): the key was refused as unknown, or a relative path was taken.
    const ok = (c: unknown) => parseApplyConfig(cfg({ stateDir: "/state.test", claudeCode: "/bin.test/claude", claudePlugins: c }), "hosta").claudePlugins;
    expect(ok({ profiles: ["/p"], ownDirs: ["~/src/own", "/srv.test/own"] })?.ownDirs).toEqual(["~/src/own", "/srv.test/own"]);
    expect(() => ok({ profiles: ["/p"], ownDirs: ["src/own"] })).toThrow("apply.claudePlugins.ownDirs[0] must be an absolute path or start with ~/");
  });

  test("containers: absent by default; composeDir required, staleImageDays 21 by default, 0 allowed, an unknown key or a bad value an error", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").containers).toBeUndefined();
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", containers: { composeDir: "/srv.test/compose" } }), "hosta").containers).toEqual({ composeDir: "/srv.test/compose", staleImageDays: 21 });
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", containers: { composeDir: "/srv.test/compose", staleImageDays: 0 } }), "hosta").containers?.staleImageDays).toBe(0);
    const bad = (c: unknown) => () => parseApplyConfig(cfg({ stateDir: "/state.test", containers: c }), "hosta");
    expect(bad({})).toThrow("apply.containers.composeDir is required");
    expect(bad({ composeDir: "rel/dir" })).toThrow("must be an absolute path");
    expect(bad({ composeDir: "/srv.test/c", staleImageDays: -1 })).toThrow("staleImageDays must be a non-negative integer");
    expect(bad({ composeDir: "/srv.test/c", staleImageDays: 1.5 })).toThrow("staleImageDays must be a non-negative integer");
    expect(bad({ composeDir: "/srv.test/c", perService: {} })).toThrow("apply.containers: unknown key perService");
    expect(bad("/srv.test/c")).toThrow("apply.containers must be an object");
  });
  test("containers.services: a policy per service (auto, report, pinned), pin only for pinned and only a digest", () => {
    // Fails on: the services parse in parseApplyConfig (config.ts): on main the key was "apply.containers: unknown key services".
    const pin = `sha256:${"e".repeat(64)}`;
    const services = { web: { policy: "auto" }, db: { policy: "pinned", pin }, cache: { policy: "pinned" }, log: { policy: "report" } } as const;
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", containers: { composeDir: "/srv.test/compose", services } }), "hosta").containers).toEqual({ composeDir: "/srv.test/compose", staleImageDays: 21, services });
    const bad = (s: unknown) => () => parseApplyConfig(cfg({ stateDir: "/state.test", containers: { composeDir: "/srv.test/c", services: s } }), "hosta");
    expect(bad([])).toThrow("apply.containers.services must be an object");
    expect(bad({ web: { policy: "latest" } })).toThrow('apply.containers.services["web"].policy must be auto, report or pinned');
    expect(bad({ web: {} })).toThrow("policy must be auto, report or pinned");
    expect(bad({ "-web": { policy: "auto" } })).toThrow("not a compose service name");
    expect(bad({ web: { policy: "auto", pin } })).toThrow("pin is only for policy pinned");
    expect(bad({ web: { policy: "pinned", pin: "1.4.0" } })).toThrow("pin must be an image digest");
    expect(bad({ web: { policy: "auto", restart: true } })).toThrow('apply.containers.services["web"]: unknown key restart');
  });
  test("containers.services check and rollback: one check kind with a timeout, rollback on by default with a check", () => {
    // Fails on: the services key list in parseApplyConfig (config.ts): on main "check" was an unknown key.
    const parse = (s: unknown) => parseApplyConfig(cfg({ stateDir: "/state.test", containers: { composeDir: "/srv.test/c", services: s } }), "hosta").containers?.services;
    expect(parse({ app: { policy: "auto", check: { http: { url: "http://localhost:8080/health" } } } })).toEqual({
      app: { policy: "auto", check: { kind: "http", url: "http://localhost:8080/health", status: 200, timeoutMs: 60_000 }, rollback: true },
    });
    expect(parse({ app: { policy: "auto", check: { http: { url: "https://localhost:8443/ready", status: 204 }, timeoutMs: 5000 }, rollback: false } })).toEqual({
      app: { policy: "auto", check: { kind: "http", url: "https://localhost:8443/ready", status: 204, timeoutMs: 5000 }, rollback: false },
    });
    expect(parse({ app: { policy: "auto", check: { exec: ["/bin/app", "selftest"] } } })?.app?.check).toEqual({ kind: "exec", argv: ["/bin/app", "selftest"], timeoutMs: 60_000 });
    expect(parse({ app: { policy: "auto", check: { healthy: true } } })?.app?.check).toEqual({ kind: "healthy", timeoutMs: 60_000 });
    const bad = (s: unknown) => () => parse(s);
    const w = 'apply.containers.services["app"]';
    expect(bad({ app: { policy: "auto", check: {} } })).toThrow(`${w}.check must have exactly one of http, exec, healthy`);
    expect(bad({ app: { policy: "auto", check: { healthy: true, exec: ["x"] } } })).toThrow("exactly one of http, exec, healthy");
    expect(bad({ app: { policy: "auto", check: { http: { url: "file:///etc/passwd" } } } })).toThrow(`${w}.check.http.url must be an http:// or https:// URL`);
    expect(bad({ app: { policy: "auto", check: { http: { url: "-K/etc/x" } } } })).toThrow("must be an http:// or https:// URL");
    expect(bad({ app: { policy: "auto", check: { http: { url: "http://localhost/", status: 99 } } } })).toThrow(`${w}.check.http.status must be an HTTP status 100-599`);
    expect(bad({ app: { policy: "auto", check: { http: { url: "http://localhost/", extra: 1 } } } })).toThrow(`${w}.check.http: unknown key extra`);
    expect(bad({ app: { policy: "auto", check: { exec: [] } } })).toThrow(`${w}.check.exec must be a non-empty array of non-empty strings`);
    expect(bad({ app: { policy: "auto", check: { exec: "/bin/app selftest" } } })).toThrow("check.exec must be a non-empty array");
    expect(bad({ app: { policy: "auto", check: { healthy: false } } })).toThrow(`${w}.check.healthy must be true`);
    expect(bad({ app: { policy: "auto", check: { healthy: true, timeoutMs: 0 } } })).toThrow(`${w}.check.timeoutMs must be an integer 1000-600000`);
    expect(bad({ app: { policy: "auto", check: { healthy: true, after: 1 } } })).toThrow(`${w}.check: unknown key after`);
    expect(bad({ app: { policy: "auto", rollback: true } })).toThrow(`${w}.rollback needs a check`);
    expect(bad({ app: { policy: "auto", check: { healthy: true }, rollback: "yes" } })).toThrow(`${w}.rollback must be true or false`);
    expect(bad({ app: { policy: "pinned", check: { healthy: true } } })).toThrow(`${w}.check is only for policy auto`);
  });
  test("claudeCode: the native binary's absolute path", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", claudeCode: "/opt.test/bin/claude" }), "hosta").claudeCode).toBe("/opt.test/bin/claude");
  });
  test("postUpgradeCheck: off by default, a package-to-argv map when given", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").postUpgradeCheck).toBeUndefined();
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", postUpgradeCheck: { git: ["git", "--version"] } }), "hosta").postUpgradeCheck).toEqual({ git: ["git", "--version"] });
  });
  test("releaseChecks couldNotRun: fail is kept on the parsed entry; keep and no key parse alike", () => {
    // Fails on: the couldNotRun spread of releaseCheck (config.ts): the key was dropped, or "keep" was kept as a value.
    const parse = (extra: object) => parseApplyConfig(cfg({ stateDir: "/state.test", riskyKeepPrevious: [], releaseChecks: [{ formula: "gadget", command: ["/c"], ...extra }] }), "hosta").releaseChecks![0]!;
    expect(parse({ couldNotRun: "fail" }).couldNotRun).toBe("fail");
    expect(parse({ couldNotRun: "keep" })).toEqual(parse({}));
    expect("couldNotRun" in parse({ couldNotRun: "keep" })).toBe(false);
  });
  test("releaseChecks: off by default; formula + command, retries 1 and timeoutSec 900 by default, optional before/after/runAs", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", riskyKeepPrevious: [] }), "hosta").releaseChecks).toBeUndefined();
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", riskyKeepPrevious: [], releaseChecks: [
      { formula: "gadget", command: ["/opt/gate.test/check", "--quick"] },
      { formula: "other", command: ["/opt/gate.test/other"], retries: 0, timeoutSec: 60, before: ["svcctl", "off", "--now"], after: ["svcctl", "on"], runAs: "svc-user", owners: ["com.example.other-server"] },
      { formula: "third", command: ["/opt/gate.test/third"], owners: ["com.example.third-server"], ownerUnloaded: "upgrade" },
      { formula: "fourth", command: ["/opt/gate.test/fourth"], owners: ["com.example.fourth-server"], ownerUnloaded: "hold" },
    ] }), "hosta");
    expect(c.releaseChecks).toEqual([
      { formula: "gadget", command: ["/opt/gate.test/check", "--quick"], retries: 1, timeoutSec: 900 },
      { formula: "other", command: ["/opt/gate.test/other"], retries: 0, timeoutSec: 60, before: ["svcctl", "off", "--now"], after: ["svcctl", "on"], runAs: "svc-user", owners: ["com.example.other-server"] },
      { formula: "third", command: ["/opt/gate.test/third"], retries: 1, timeoutSec: 900, owners: ["com.example.third-server"], ownerUnloaded: "upgrade" },
      { formula: "fourth", command: ["/opt/gate.test/fourth"], retries: 1, timeoutSec: 900, owners: ["com.example.fourth-server"] },
    ]);
  });
  test("reviewers: a list loads in order, a single reviewer is a list of one, both or an empty or repeated one is an error", () => {
    // Fails on: reviewerFields in config.ts (the `reviewers` key was unknown, so the list form was refused).
    const cmd = (name: string) => ({ type: "command", name, argv: [`${name}-cmd`] });
    const list = parseApplyConfig(cfg({ stateDir: "/state.test", reviewers: [cmd("first"), cmd("second")] }), "hosta");
    expect(list.reviewers?.map((r) => r.name)).toEqual(["first", "second"]);
    expect(list.reviewer?.name).toBe("first");
    const one = parseApplyConfig(cfg({ stateDir: "/state.test", reviewer: cmd("solo") }), "hosta");
    expect(one.reviewers?.map((r) => r.name)).toEqual(["solo"]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").reviewers).toBeUndefined();
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", reviewer: cmd("a"), reviewers: [cmd("b")] }), "hosta")).toThrow(/both set/);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", reviewers: [] }), "hosta")).toThrow(/non-empty list/);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", reviewers: "x" }), "hosta")).toThrow(/non-empty list/);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", reviewers: [cmd("a"), cmd("a")] }), "hosta")).toThrow(/two reviewers are named a/);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", reviewers: [{ ...cmd("a"), bogus: 1 }] }), "hosta")).toThrow(/unknown key bogus/);
  });
  test("notify [] is kept: log-only by choice, not unconfigured", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", notify: [] }), "hosta").notify).toEqual([]);
  });
  test('inPlaceCasks takes "*" as a whole entry: alone or beside names', () => {
    // Fails on: the "*" entry being refused or dropped in parseApplyConfig (config.ts): a host could not opt every cask in.
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", inPlaceCasks: ["*"] }), "hosta").inPlaceCasks).toEqual(["*"]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", inPlaceCasks: ["tool", "*"] }), "hosta").inPlaceCasks).toEqual(["tool", "*"]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").inPlaceCasks).toEqual([]);
  });
  test("a deferred entry's label: a string or a list, de-duplicated, optional", () => {
    const one = parseApplyConfig(cfg({ stateDir: "/s", deferred: [{ ...SVC, label: "com.vendor.example-server" }] }), "hosta");
    expect(one.deferred[0]!.label).toEqual(["com.vendor.example-server"]);
    const many = parseApplyConfig(cfg({ stateDir: "/s", deferred: [{ ...SVC, label: ["com.vendor.a", "com.vendor.b", "com.vendor.a"] }] }), "hosta");
    expect(many.deferred[0]!.label).toEqual(["com.vendor.a", "com.vendor.b"]);
    expect(parseApplyConfig(cfg({ stateDir: "/s", deferred: [SVC] }), "hosta").deferred[0]!.label).toBeUndefined();
    // Brew's own labels carry "@" and "+" (OUP-710).
    const brewy = parseApplyConfig(cfg({ stateDir: "/s", deferred: [{ ...SVC, label: ["homebrew.mxcl.postgresql@17", "homebrew.mxcl.gtk+3"] }] }), "hosta");
    expect(brewy.deferred[0]!.label).toEqual(["homebrew.mxcl.postgresql@17", "homebrew.mxcl.gtk+3"]);
    // A package-style name with "@" or "+" fits the reader's class and keeps loading (OUP-717).
    expect(parseApplyConfig(cfg({ stateDir: "/s", deferred: [{ ...SVC, name: "openssl@3" }] }), "hosta").deferred[0]!.name).toBe("openssl@3");
  });
  test("everything host-specific is read from the file", () => {
    const c = parseApplyConfig(cfg({
      host: "hostn", stateDir: "/state.test", npm: null, typeBTaps: ["Example/Svc"], approvedTapsFile: "/conf.test/taps.tsv",
      pinRoots: ["/repos.test"], caskExclude: ["big"], inPlaceCasks: ["tool"], stuckAfter: 5, deferred: [SVC],
      restartHelper: { path: "/usr/local/sbin/helper.test", packages: ["svc"], detached: ["net"] },
      notify: ["send-notice", "--to", "ops"], reviewer: { type: "command", name: "r", argv: ["review-cmd"] }, timeoutMs: 1000,
    }), "hosta");
    expect(c).toMatchObject({ host: "hostn", npm: null, inPlaceCasks: ["tool"], typeBTaps: ["example/svc"], stuckAfter: 5, deferred: [SVC], notify: ["send-notice", "--to", "ops"] });
    expect(c.restartHelper).toEqual({ path: "/usr/local/sbin/helper.test", packages: ["svc"], detached: ["net"], delaySec: undefined });
    expect(c.reviewer).toMatchObject({ type: "command", name: "r" });
  });
  test("labelRestart: skip or an absolute argv, per literal label", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", labelRestart: { "org.example.a+b": "skip", "org.example.d": ["/opt/owner.test/restart", "--wait"] } }), "hosta");
    expect(c.labelRestart).toEqual({ "org.example.a+b": "skip", "org.example.d": ["/opt/owner.test/restart", "--wait"] });
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").labelRestart).toBeUndefined();
  });
  test('labelRestart: "kickstart" is an explicit allow entry', () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", labelRestart: { "org.example.k": "kickstart", "org.example.s": "skip" } }), "hosta");
    expect(c.labelRestart).toEqual({ "org.example.k": "kickstart", "org.example.s": "skip" });
  });
  test("staleKegUnlisted: kickstart or report; absent is kickstart (the behavior before it)", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", staleKegUnlisted: "report" }), "hosta").staleKegUnlisted).toBe("report");
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", staleKegUnlisted: "kickstart" }), "hosta").staleKegUnlisted).toBe("kickstart");
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").staleKegUnlisted).toBe("kickstart");
  });
  test("cruftBackupPrefixes: absent is undefined; a list of file name prefixes; a path or an empty entry is refused", () => {
    // Fails on: config.ts reading cruftBackupPrefixes (the key missing from KEYS or from the returned config) and the name check.
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").cruftBackupPrefixes).toBeUndefined();
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", cruftBackupPrefixes: ["tool-a.pre-", "tool-b.stale-"] }), "hosta").cruftBackupPrefixes).toEqual(["tool-a.pre-", "tool-b.stale-"]);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", cruftBackupPrefixes: ["a/b"] }), "hosta")).toThrow(/cruftBackupPrefixes/);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", cruftBackupPrefixes: [""] }), "hosta")).toThrow(/cruftBackupPrefixes/);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", cruftBackupPrefixes: "tool-a.pre-" }), "hosta")).toThrow();
    // Fails on: config.ts length / dots-and-dashes refusal (a prefix of "." or "-" or one character would match nearly every file name).
    for (const bad of [".", "-", "a", "..", ".-.", "---"]) expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", cruftBackupPrefixes: [bad] }), "hosta")).toThrow(/at least 2/);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", cruftBackupPrefixes: ["a-", ".b"] }), "hosta").cruftBackupPrefixes).toEqual(["a-", ".b"]);
  });
  test("staleOwners: off by default; a list of label globs with an optional probe argv and health URL", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "hosta").staleOwners).toBeUndefined();
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", staleOwners: [{ match: "org.example.*" }, { match: "org.example.svc", probe: ["/opt/svc.test/idle", "--quiet"], health: "http://127.0.0.1:8080/health" }] }), "hosta");
    expect(c.staleOwners).toEqual([{ match: "org.example.*" }, { match: "org.example.svc", probe: ["/opt/svc.test/idle", "--quiet"], health: "http://127.0.0.1:8080/health" }]);
  });
  test("restartHelper timeoutSec: a positive integer of at most 2147483, kept", () => {
    const h = (t: unknown) => cfg({ stateDir: "/s", restartHelper: { path: "/usr/local/sbin/helper.test", packages: ["svc"], timeoutSec: t } });
    expect(parseApplyConfig(h(30), "hosta").restartHelper?.timeoutSec).toBe(30);
    expect(() => parseApplyConfig(h(0), "hosta")).toThrow(/restartHelper\.timeoutSec/);
    expect(() => parseApplyConfig(h(2147484), "hosta")).toThrow(/at most 2147483/);
  });
  test("staleOwners restartTimeoutSec: a positive integer, kept", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", staleOwners: [{ match: "org.x", restartTimeoutSec: 600 }] }), "hosta").staleOwners).toEqual([{ match: "org.x", restartTimeoutSec: 600 }]);
    expect(() => parseApplyConfig(cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restartTimeoutSec: 0 }] }), "hosta")).toThrow(/restartTimeoutSec/);
    // A timer takes at most 2^31-1 ms: the bound is 2147483 s.
    expect(parseApplyConfig(cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restartTimeoutSec: 2147483 }] }), "hosta").staleOwners?.[0]?.restartTimeoutSec).toBe(2147483);
    expect(() => parseApplyConfig(cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restartTimeoutSec: 2147484 }] }), "hosta")).toThrow(/restartTimeoutSec must be a positive integer of at most 2147483/);
  });
  test("staleOwners restart: an entry of exactly 4096 characters is kept", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: ["/usr/local/sbin/x", "a".repeat(4096)] }] }), "hosta").staleOwners?.[0]?.restart).toHaveLength(2);
  });
  test("staleOwners restart: an argv of 64 entries is kept and one of 65 is refused at load (OUP-288 2)", () => {
    const argv = (n: number) => ["/usr/local/sbin/x", ...Array.from({ length: n - 1 }, (_, i) => `a${i}`)];
    expect(parseApplyConfig(cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: argv(64) }] }), "hosta").staleOwners?.[0]?.restart).toHaveLength(64);
    expect(() => parseApplyConfig(cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: argv(65) }] }), "hosta")).toThrow(/at most 64 entries/);
  });
  test("staleOwners restart: an argv whose first entry is an absolute path is kept as given", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", staleOwners: [{ match: "org.example.host", restart: ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "example-host"] }] }), "hosta");
    expect(c.staleOwners).toEqual([{ match: "org.example.host", restart: ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "example-host"] }]);
  });
  test("staleOwners restart: kickstart (default) or bootout+bootstrap of an absolute plist; healthWithinSec", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", staleOwners: [
      { match: "org.example.k", restart: "kickstart" },
      { match: "org.example.gate", probe: ["/usr/local/libexec/example-idle"], health: "http://127.0.0.1:8091/status", restart: { bootstrap: "/Library/LaunchDaemons/org.example.gate.plist" }, healthWithinSec: 120 },
    ] }), "hosta");
    expect(c.staleOwners).toEqual([
      { match: "org.example.k", restart: "kickstart" },
      { match: "org.example.gate", probe: ["/usr/local/libexec/example-idle"], health: "http://127.0.0.1:8091/status", restart: { bootstrap: "/Library/LaunchDaemons/org.example.gate.plist" }, healthWithinSec: 120 },
    ]);
  });
  test("labelRestart: a label named like a prototype key is an own label, never the prototype", () => {
    // Mutant caught: labelRestart built by assignment ("__proto__" set the object's prototype; the label was lost).
    const c = parseApplyConfig('{"apply":{"stateDir":"/state.test","labelRestart":{"__proto__":"skip","constructor":["/opt/owner.test/r"]}}}', "hosta");
    const l = c.labelRestart!;
    expect(Object.hasOwn(l, "__proto__")).toBe(true);
    expect(Object.hasOwn(l, "constructor")).toBe(true);
    expect(Object.getPrototypeOf(l)).toBe(Object.prototype);
    expect(l["constructor"]).toEqual(["/opt/owner.test/r"]);
  });
  for (const [label, text, err] of [
    ["not JSON", "{", /not valid JSON/],
    ["no apply object", "{}", /"apply" object/],
    ["no stateDir", cfg({}), /stateDir is required/],
    ["a relative path", cfg({ stateDir: "state" }), /absolute path/],
    ["an unknown key", cfg({ stateDir: "/s", caskExclud: [] }), /unknown key caskExclud/],
    ['"*" twice in inPlaceCasks', cfg({ stateDir: "/s", inPlaceCasks: ["*", "*"] }), /inPlaceCasks.*"\*"/],
    ['"*" inside a name in inPlaceCasks', cfg({ stateDir: "/s", inPlaceCasks: ["a*"] }), /inPlaceCasks.*"a\*"/],
    ['"*" at the start of a name in inPlaceCasks', cfg({ stateDir: "/s", inPlaceCasks: ["*a"] }), /inPlaceCasks.*"\*a"/],
    ['a null entry in inPlaceCasks', cfg({ stateDir: "/s", inPlaceCasks: [null] }), /array of non-empty strings/],
    ['a number in inPlaceCasks', cfg({ stateDir: "/s", inPlaceCasks: 1 }), /array of non-empty strings/],
    ['a bare "*" instead of a list for inPlaceCasks', cfg({ stateDir: "/s", inPlaceCasks: "*" }), /array of non-empty strings/],
    ["a string for inPlaceCasks", cfg({ stateDir: "/s", inPlaceCasks: "tool" }), /array of non-empty strings/],
    ["an empty entry in inPlaceCasks", cfg({ stateDir: "/s", inPlaceCasks: [""] }), /array of non-empty strings/],
    ["a non-string entry in inPlaceCasks", cfg({ stateDir: "/s", inPlaceCasks: [1] }), /array of non-empty strings/],
    ["a nested list in inPlaceCasks", cfg({ stateDir: "/s", inPlaceCasks: [["tool"]] }), /array of non-empty strings/],
    ["a string for caskExclude", cfg({ stateDir: "/s", caskExclude: "big" }), /array of non-empty strings/],
    ["a string for heldByDesign", cfg({ stateDir: "/s", heldByDesign: "head-tool" }), /array of non-empty strings/],
    ["an empty entry in heldByDesign", cfg({ stateDir: "/s", heldByDesign: [""] }), /array of non-empty strings/],
    ["a zero per-package upgrade limit", cfg({ stateDir: "/s", upgradeTimeoutMs: 0 }), /positive integer/],
    ["a per-package upgrade limit past the timer range", cfg({ stateDir: "/s", upgradeTimeoutMs: 2147483648 }), /at most 2147483647/],
    ["a zero threshold", cfg({ stateDir: "/s", stuckAfter: 0 }), /positive integer/],
    ["an incomplete deferred service", cfg({ stateDir: "/s", deferred: [{ name: "svc" }] }), /deferred\[0\]\.waiter is required/],
    ["a deferred label that is not a string or a list", cfg({ stateDir: "/s", deferred: [{ ...SVC, label: 5 }] }), /deferred\[0\]\.label must be a launchd label or a non-empty list of them/],
    ["an empty deferred label list", cfg({ stateDir: "/s", deferred: [{ ...SVC, label: [] }] }), /deferred\[0\]\.label must be a launchd label or a non-empty list of them/],
    ["an empty deferred label", cfg({ stateDir: "/s", deferred: [{ ...SVC, label: "" }] }), /deferred\[0\]\.label must be a launchd label/],
    ["a deferred label with a slash in a list", cfg({ stateDir: "/s", deferred: [{ ...SVC, label: ["com.vendor.ok", "system/com.vendor.bad"] }] }), /deferred\[0\]\.label\[1\] must be a launchd label/],
    ["a deferred service name with a space", cfg({ stateDir: "/s", deferred: [{ ...SVC, name: "Example Server" }] }), /deferred\[0\]\.name must be 1-80 characters/],
    ["a deferred service name with a comma", cfg({ stateDir: "/s", deferred: [{ ...SVC, name: "a,b" }] }), /deferred\[0\]\.name must be 1-80 characters/],
    ["a deferred service name with a bracket", cfg({ stateDir: "/s", deferred: [{ ...SVC, name: "a(b)" }] }), /deferred\[0\]\.name must be 1-80 characters/],
    ["a deferred service name past 80 characters", cfg({ stateDir: "/s", deferred: [{ ...SVC, name: "x".repeat(81) }] }), /deferred\[0\]\.name must be 1-80 characters/],
    ["a deferred service name ending in a semicolon", cfg({ stateDir: "/s", deferred: [{ ...SVC, name: "redis;" }] }), /deferred\[0\]\.name .* it may not end in a semicolon/],
    ["a bad reviewer", cfg({ stateDir: "/s", reviewer: { type: "x", name: "r" } }), /reviewer type/],
    ["a relative claudeCode", cfg({ stateDir: "/s", claudeCode: "bin/claude" }), /claudeCode must be an absolute path/],
    ["a postUpgradeCheck that is not an object", cfg({ stateDir: "/s", postUpgradeCheck: ["git"] }), /postUpgradeCheck must be an object/],
    ["a postUpgradeCheck with an empty argv", cfg({ stateDir: "/s", postUpgradeCheck: { git: [] } }), /postUpgradeCheck\["git"\] must be a non-empty array of non-empty strings/],
    ["a postUpgradeCheck with a non-string argv entry", cfg({ stateDir: "/s", postUpgradeCheck: { git: ["git", 1] } }), /postUpgradeCheck\["git"\] must be/],
    ["a notify with an empty string", cfg({ stateDir: "/s", notify: [""] }), /array of non-empty strings/],
    ["a labelRestart command with a relative argv0", cfg({ stateDir: "/s", labelRestart: { "org.example.x": ["restart.sh"] } }), /labelRestart\["org\.example\.x"\] must be "skip", "kickstart" or a non-empty argv array whose first entry is an absolute path/],
    ["an empty labelRestart command", cfg({ stateDir: "/s", labelRestart: { "org.example.x": [] } }), /labelRestart\["org\.example\.x"\] must be/],
    ["a labelRestart number", cfg({ stateDir: "/s", labelRestart: { "org.example.x": 1 } }), /labelRestart\["org\.example\.x"\] must be/],
    ["a labelRestart word other than skip", cfg({ stateDir: "/s", labelRestart: { "org.example.x": "restart" } }), /labelRestart\["org\.example\.x"\] must be/],
    ["a labelRestart object value", cfg({ stateDir: "/s", labelRestart: { "org.example.x": { argv: ["/a"] } } }), /labelRestart\["org\.example\.x"\] must be/],
    ["a labelRestart that is not an object", cfg({ stateDir: "/s", labelRestart: ["org.example.x"] }), /labelRestart must be an object/],
    ["a staleKegUnlisted other than kickstart or report", cfg({ stateDir: "/s", staleKegUnlisted: "skip" }), /apply\.staleKegUnlisted must be "kickstart" or "report"/],
    ["a staleKegUnlisted null", cfg({ stateDir: "/s", staleKegUnlisted: null }), /apply\.staleKegUnlisted must be "kickstart" or "report"/],
    ["a staleKegUnlisted that is not a string", cfg({ stateDir: "/s", staleKegUnlisted: true }), /apply\.staleKegUnlisted must be "kickstart" or "report"/],
    ["a labelRestart argv with an empty argument", cfg({ stateDir: "/s", labelRestart: { "org.example.x": ["/a", ""] } }), /labelRestart\["org\.example\.x"\] must be/],
    ["a staleOwners that is not an array", cfg({ stateDir: "/s", staleOwners: { match: "x" } }), /apply\.staleOwners must be an array/],
    ["a staleOwners entry that is not an object", cfg({ stateDir: "/s", staleOwners: ["org.x"] }), /apply\.staleOwners\[0\] must be an object/],
    ["a staleOwners entry with no match", cfg({ stateDir: "/s", staleOwners: [{ probe: ["/a"] }] }), /apply\.staleOwners\[0\]\.match is required/],
    ["a staleOwners entry with an unknown key", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", probes: ["/a"] }] }), /apply\.staleOwners\[0\]: unknown key probes/],
    ["a staleOwners probe with a relative argv0", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", probe: ["idle.sh"] }] }), /apply\.staleOwners\[0\]\.probe\[0\] must be an absolute path/],
    ["a staleOwners probe that is empty", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", probe: [] }] }), /apply\.staleOwners\[0\]\.probe must be a non-empty array/],
    ["a staleOwners restart word other than kickstart", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: "bootstrap" }] }), /apply\.staleOwners\[0\]\.restart must be "kickstart", \{"bootstrap": "<absolute plist path>"\} or an argv of at most 64 entries, non-empty strings \(no NUL, at most 4096 characters each\) whose first entry is an absolute path/],
    ["a staleOwners bootstrap with a relative plist", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: { bootstrap: "org.x.plist" } }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart argv that is empty", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: [] }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart argv with a non-string entry", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: ["/usr/bin/sudo", 1] }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart argv with an empty-string entry", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: ["/usr/bin/sudo", ""] }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart argv with a NUL byte in an entry", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: ["/usr/local/sbin/x", "a\u0000b"] }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart argv with an entry over 4096 characters", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: ["/usr/local/sbin/x", "a".repeat(4097)] }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart argv with a relative first entry", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: ["sudo", "-n", "/usr/local/sbin/x"] }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners restart object with another key", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", restart: { bootstrap: "/L/org.x.plist", how: 1 } }] }), /apply\.staleOwners\[0\]\.restart must be/],
    ["a staleOwners healthWithinSec of zero", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", healthWithinSec: 0 }] }), /apply\.staleOwners\[0\]\.healthWithinSec must be a positive integer/],
    ["a staleOwners health that is not a URL", cfg({ stateDir: "/s", staleOwners: [{ match: "org.x", health: "localhost:8080" }] }), /apply\.staleOwners\[0\]\.health must be an http\(s\) URL/],
    ["a releaseChecks that is not an array", cfg({ stateDir: "/s", releaseChecks: { formula: "x" } }), /apply\.releaseChecks must be an array/],
    ["a releaseChecks entry that is not an object", cfg({ stateDir: "/s", releaseChecks: ["gadget"] }), /apply\.releaseChecks\[0\] must be an object/],
    ["a releaseChecks entry with an unknown key", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], retry: 2 }] }), /apply\.releaseChecks\[0\]: unknown key retry/],
    ["a releaseChecks entry with no formula", cfg({ stateDir: "/s", releaseChecks: [{ command: ["/c"] }] }), /apply\.releaseChecks\[0\]\.formula is required/],
    ["a releaseChecks entry with no command", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget" }] }), /apply\.releaseChecks\[0\]\.command is required/],
    ["a releaseChecks command that is empty", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: [] }] }), /apply\.releaseChecks\[0\]\.command must be a non-empty array/],
    ["a releaseChecks retries that is negative", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], retries: -1 }] }), /apply\.releaseChecks\[0\]\.retries must be a non-negative integer/],
    ["a releaseChecks timeoutSec of zero", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], timeoutSec: 0 }] }), /apply\.releaseChecks\[0\]\.timeoutSec must be a positive integer/],
    ["a releaseChecks before that is empty", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], before: [] }] }), /apply\.releaseChecks\[0\]\.before must be a non-empty array/],
    ["a releaseChecks runAs that is not a user name", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], runAs: "-u root" }] }), /apply\.releaseChecks\[0\]\.runAs must be a user name/],
    ["a releaseChecks owners that is empty", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], owners: [] }] }), /apply\.releaseChecks\[0\]\.owners must be a non-empty array/],
    ["a releaseChecks ownerUnloaded that is not hold or upgrade", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], owners: ["org.x"], ownerUnloaded: "skip" }] }), /apply\.releaseChecks\[0\]\.ownerUnloaded must be "hold" or "upgrade"/],
    ["a releaseChecks couldNotRun that is not keep or fail", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], couldNotRun: "ignore" }] }), /apply\.releaseChecks\[0\]\.couldNotRun must be "keep" or "fail"/],
    ["a releaseChecks couldNotRun fail for tailscale", cfg({ stateDir: "/s", releaseChecks: [{ formula: "example/tap/tailscale", command: ["/c"], couldNotRun: "fail" }] }), /apply\.releaseChecks\[0\]\.couldNotRun is not for tailscale/],
    ["a releaseChecks ownerUnloaded with no owners", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], ownerUnloaded: "upgrade" }] }), /apply\.releaseChecks\[0\]\.ownerUnloaded needs owners/],
    ["a releaseChecks owners entry that is not a string", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"], owners: [1] }] }), /apply\.releaseChecks\[0\]\.owners must be a non-empty array/],
    ["a releaseChecks formula listed twice", cfg({ stateDir: "/s", releaseChecks: [{ formula: "gadget", command: ["/c"] }, { formula: "example/tap/gadget", command: ["/d"] }] }), /apply\.releaseChecks\[1\]\.formula gadget is listed twice/],
  ] as const) {
    test(`${label} is an error`, () => expect(() => parseApplyConfig(text, "hosta")).toThrow(err));
  }
  test("${NAME} in a config value is read from the environment; unset or empty is an error naming it (#9)", () => {
    const text = cfg({ stateDir: "${OUP_STATE}/s", reviewer: { type: "openai", name: "h", baseUrls: ["${base_url}"], model: "m", headers: { "X-Key": "${OUP_KEY}" } }, notify: ["/bin/echo", "$HOME $1 ${1X} $"] });
    const c = parseApplyConfig(text, "hosta", { OUP_STATE: "/state.test", base_url: "https://h.test/v1", OUP_KEY: 'k"\\' });
    expect(c.stateDir).toBe("/state.test/s");
    expect(c.reviewer).toMatchObject({ baseUrls: ["https://h.test/v1"], headers: { "X-Key": 'k"\\' } });
    expect(c.notify).toEqual(["/bin/echo", "$HOME $1 ${1X} $"]);
    expect(() => parseApplyConfig(text, "hosta", { OUP_STATE: "/state.test", base_url: "https://h.test/v1" })).toThrow("OUP_KEY");
    expect(() => parseApplyConfig(text, "hosta", { OUP_STATE: "/state.test", base_url: "https://h.test/v1", OUP_KEY: "" })).toThrow("OUP_KEY");
  });
});

describe("parseApplyConfig: restart", () => {
  const S = { stateDir: "/state.test" };
  const svc = { name: "example-service", command: ["/usr/local/bin/example-restart", "a b;c"], order: 2 };
  // Fails on: the `restart` branch of parseApplyConfig (absent: the key is not returned, so the formula stays held).
  test("absent: no restart key; present: services keep their argv as an array and the guard is read", () => {
    expect(parseApplyConfig(cfg(S), "hosta").restart).toBeUndefined();
    const c = parseApplyConfig(cfg({ ...S, restart: { guard: ["/usr/local/bin/example-idle"], services: [svc, { ...svc, name: "other", order: 1, timeoutSec: 5 }] } }), "hosta");
    expect(c.restart).toEqual({ guard: ["/usr/local/bin/example-idle"], services: [svc, { name: "other", command: svc.command, order: 1, timeoutSec: 5 }] });
  });
  test("mistakes are errors: unknown key, a shell string, a relative argv, a missing or fractional order, a repeated name, no services", () => {
    const bad = (restart: unknown) => () => parseApplyConfig(cfg({ ...S, restart }), "hosta");
    expect(bad({ services: [svc], extra: 1 })).toThrow("apply.restart: unknown key extra");
    expect(bad({ services: [{ ...svc, extra: 1 }] })).toThrow("apply.restart.services[0]: unknown key extra");
    expect(bad({ services: [{ ...svc, command: "/usr/local/bin/example-restart a" }] })).toThrow("services[0].command must be an argv");
    expect(bad({ services: [{ ...svc, command: ["example-restart"] }] })).toThrow("first entry is an absolute path");
    expect(bad({ services: [{ name: "x", command: svc.command }] })).toThrow("services[0].order must be an integer");
    expect(bad({ services: [{ ...svc, order: 1.5 }] })).toThrow("order must be an integer");
    expect(bad({ services: [svc, svc] })).toThrow("is listed twice");
    expect(bad({ services: [] })).toThrow("services must be a non-empty array");
    expect(bad({ services: [svc], guard: "/usr/local/bin/g" })).toThrow("restart.guard must be an argv");
  });
});

describe("apply.runningApps (what happens when a cask's app is running)", () => {
  const parse = (runningApps: unknown, more: Record<string, unknown> = {}) => parseApplyConfig(cfg({ stateDir: "/s", runningApps, ...more }), "hosta");
  const RESTART = { cask: "browser", policy: "restart", stop: { app: "Browser" }, start: { app: "Browser" } };
  test("the default is no entry: every cask keeps today's wait", () => {
    // Fails on: the default of runningApps in parseApplyConfig (config.ts): a host that never set the key got a policy.
    expect(parse(undefined).runningApps).toEqual([]);
    expect(parse([]).runningApps).toEqual([]);
  });
  test("wait and in-place entries take no restart keys", () => {
    // Fails on: the policy parse (config.ts): a wait or in-place entry was refused or lost its policy.
    expect(parse([{ cask: "a", policy: "wait" }, { cask: "b", policy: "in-place" }]).runningApps).toEqual([{ cask: "a", policy: "wait" }, { cask: "b", policy: "in-place" }]);
  });
  test.each([
    ["an app name", { app: "Example Browser" }, { app: "Example Browser" }],
    ["a launchd label", { launchd: "org.example.browser" }, { launchd: "org.example.browser" }],
    ["an argv", ["/opt/example/bin/quit", "--now"], ["/opt/example/bin/quit", "--now"]],
  ])("a stop given as %s is read as written", (_n, stop, want) => {
    // Fails on: the stop form parse (config.ts): a form staleOwners-style config used was refused or changed.
    // A launchd stop is paired with the start that loads the job again.
    const start = !Array.isArray(stop) && "launchd" in stop ? { launchd: stop.launchd, bootstrap: "/Library/LaunchAgents/x.plist" } : RESTART.start;
    expect(parse([{ ...RESTART, stop, start }]).runningApps[0]!.stop).toEqual(want);
  });
  test.each([
    ["an app name", { app: "Example Browser" }, { app: "Example Browser" }],
    ["a launchd label (kickstart)", { launchd: "org.example.browser" }, { launchd: "org.example.browser" }],

    ["an argv", ["/opt/example/bin/open-it"], ["/opt/example/bin/open-it"]],
  ])("a start given as %s is read as written", (_n, start, want) => {
    // Fails on: the start form parse (config.ts): a start form was refused or changed.
    expect(parse([{ ...RESTART, start }]).runningApps[0]!.start).toEqual(want);
  });
  test.each([
    ["kill", ["/bin/kill", "-9", "1234"]],
    ["pkill", ["/usr/bin/pkill", "-x", "Example"]],
    ["killall", ["/usr/bin/killall", "Example"]],
    ["launchctl kill", ["/bin/launchctl", "kill", "SIGTERM", "gui/501/org.example.a"]],
    ["kickstart -k", ["/bin/launchctl", "kickstart", "-k", "gui/501/org.example.a"]],
    ["kickstart -kp", ["/bin/launchctl", "kickstart", "-kp", "gui/501/org.example.a"]],
    ["kickstart --kill", ["/bin/launchctl", "kickstart", "--kill", "gui/501/org.example.a"]],
  ])("an argv that is a %s is refused in stop, start, probe and health: oUpdate sends no signal", (_n, argv) => {
    // Fails on: the signal-verb check on the argv forms (config.ts): a configured kill reached the host through the restart policy.
    for (const key of ["stop", "start", "probe", "health"]) expect(() => parse([{ ...RESTART, [key]: argv }]), key).toThrow(/sends no signal/);
  });
  test.each([
    ["env kill", ["/usr/bin/env", "kill", "-9", "1234"]],
    ["env with a variable before /bin/kill", ["/usr/bin/env", "A=1", "/bin/kill", "1234"]],
    ["nice -n 5 pkill", ["/usr/bin/nice", "-n", "5", "/usr/bin/pkill", "-x", "Example"]],
    ["sudo killall", ["/usr/bin/sudo", "/usr/bin/killall", "Example"]],
    ["KILL in capitals (the file system ignores case)", ["/bin/KILL", "1234"]],
    ["Killall in mixed case", ["/usr/bin/Killall", "Example"]],
    ["sh -c with a kill", ["/bin/sh", "-c", "kill $(pgrep -x Example)"]],
    ["zsh -c with a pkill after another command", ["/bin/zsh", "-c", "true; pkill -x Example"]],
    ["bash -c with launchctl kickstart -k", ["/bin/bash", "-c", "launchctl kickstart -k gui/501/org.example.a"]],
    ["osascript running a killall", ["/usr/bin/osascript", "-e", 'do shell script "killall Example"']],
    ["launchctl stop", ["/bin/launchctl", "stop", "org.example.a"]],
    ["launchctl remove", ["/bin/launchctl", "remove", "org.example.a"]],
    ["launchctl bootout as an argv (the launchd form is checked against its start; an argv is not)", ["/bin/launchctl", "bootout", "gui/501/org.example.a"]],
    ["launchctl unload", ["/bin/launchctl", "unload", "/Library/LaunchAgents/org.example.a.plist"]],
    ["env launchctl kill", ["/usr/bin/env", "launchctl", "kill", "TERM", "gui/501/org.example.a"]],
    ["a shell whose positional words are kickstart -k", ["/bin/sh", "-c", 'launchctl "$0" "$1" gui/501/x', "kickstart", "-k"]],
    ["launchctl asuser running kill", ["/bin/launchctl", "asuser", "501", "/bin/kill", "1"]],
    ["env -S with a kill in its string", ["/usr/bin/env", "-S", "kill 1234"]],
    ["script running kill", ["/usr/bin/script", "-q", "/dev/null", "/bin/kill", "1"]],
    ["sandbox-exec running kill", ["/usr/bin/sandbox-exec", "-n", "no-network", "/bin/kill", "1"]],
  ])("an argv that is %s is refused in stop, start, probe and health", (_n, argv) => {
    // Fails on: signalArgv reading only the program's own last path part, in lower case (config.ts): a wrapper, a shell script, a case variant or a launchctl
    // verb that signals or unloads a job reached the host.
    for (const key of ["stop", "start", "probe", "health"]) expect(() => parse([{ ...RESTART, [key]: argv }]), key).toThrow(/sends no signal/);
  });
  test.each([
    ["an env with a variable before a quit", ["/usr/bin/env", "LANG=C", "/opt/example/quit"]],
    ["a sh -c that only runs a quit", ["/bin/sh", "-c", "/opt/example/quit --graceful"]],
    ["a word that only contains kill", ["/opt/example/skill-check", "--killer-feature"]],
    ["a shell script whose words only contain kill", ["/bin/sh", "-c", "echo skilled; /opt/example/killjoy-off"]],
    ["an osascript quit", ["/usr/bin/osascript", "-e", 'tell application "Example" to quit']],
    ["a launchctl print", ["/bin/launchctl", "print", "gui/501/org.example.a"]],
  ])("%s is accepted: only a signal or an unload is refused", (_n, argv) => {
    // Fails on: the wider check (config.ts) refusing an argv that sends no signal.
    expect(parse([{ ...RESTART, probe: argv }]).runningApps[0]!.probe).toEqual(argv);
  });
  test("a plain launchctl kickstart argv is accepted (only the -k form is a signal)", () => {
    // Fails on: the kickstart check refusing every kickstart (config.ts): the plain, safe form was refused.
    expect(parse([{ ...RESTART, start: ["/bin/launchctl", "kickstart", "gui/501/org.example.a"] }]).runningApps[0]!.start).toEqual(["/bin/launchctl", "kickstart", "gui/501/org.example.a"]);
  });
  test("a launchd stop pairs with a launchd start that has a bootstrap plist, and a kickstart start pairs with an app or argv stop", () => {
    // Fails on: the pairing check in runningApp() (config.ts): bootout followed by a kickstart that can never bring the job back.
    const plist = "/Library/LaunchAgents/org.example.a.plist";
    expect(parse([{ ...RESTART, stop: { launchd: "org.example.a" }, start: { launchd: "org.example.a", bootstrap: plist } }]).runningApps[0]!.start).toEqual({ launchd: "org.example.a", bootstrap: plist });
    expect(parse([{ ...RESTART, stop: { app: "A" }, start: { launchd: "org.example.a" } }]).runningApps[0]!.start).toEqual({ launchd: "org.example.a" });
    expect(parse([{ ...RESTART, stop: ["/opt/example/quit"], start: { launchd: "org.example.a" } }]).runningApps).toHaveLength(1);
    // A launchd stop unloads the job: only a start that loads it again will do, not an app open or an argv (the job stays unloaded until next login).
    for (const start of [{ app: "A" }, ["/opt/example/open-it"]]) expect(() => parse([{ ...RESTART, stop: { launchd: "org.example.a" }, start }])).toThrow(/launchd stop unloads the job/);
  });
  test("a launchd start with a plist is read as written, paired with the launchd stop of the same label", () => {
    // Fails on: the start form parse (config.ts): the bootstrap form was refused or changed.
    const start = { launchd: "org.example.browser", bootstrap: "/Library/LaunchAgents/org.example.browser.plist" };
    expect(parse([{ ...RESTART, stop: { launchd: "org.example.browser" }, start }]).runningApps[0]!.start).toEqual(start);
  });
  test("a bootstrap start needs a launchd stop of the same label: an app or argv stop never unloaded the job, another label is another job", () => {
    // Fails on: the bootstrap pairing check in runningApp() (config.ts): a bootstrap of a job that is still loaded fails "already loaded" on every run.
    const start = { launchd: "org.example.a", bootstrap: "/Library/LaunchAgents/org.example.a.plist" };
    for (const stop of [{ app: "A" }, ["/opt/example/quit"], { launchd: "org.example.b" }]) expect(() => parse([{ ...RESTART, stop, start }])).toThrow(/bootstrap start needs a launchd stop of the same label/);
  });
  test("a restart entry with probe, health and a timeout keeps them; the timeout defaults to 300 s", () => {
    // Fails on: the probe, health and timeoutSec keys in the parse (config.ts).
    const e = parse([{ ...RESTART, probe: ["/opt/example/idle"], health: ["/opt/example/up"], timeoutSec: 60 }]).runningApps[0]!;
    expect(e).toMatchObject({ cask: "browser", policy: "restart", probe: ["/opt/example/idle"], health: ["/opt/example/up"], timeoutSec: 60 });
    expect(parse([RESTART]).runningApps[0]!.timeoutSec).toBe(300);
  });
  test.each([
    ["an unknown policy", [{ cask: "a", policy: "kill" }], /policy must be one of wait, in-place or restart/],
    ["no policy", [{ cask: "a" }], /policy must be one of/],
    ["restart without stop", [{ cask: "a", policy: "restart", start: { app: "A" } }], /restart needs stop and start/],
    ["restart without start", [{ cask: "a", policy: "restart", stop: { app: "A" } }], /restart needs stop and start/],
    ["a probe on a wait entry", [{ cask: "a", policy: "wait", probe: ["/opt/x"] }], /only a restart entry takes/],
    ["a stop on an in-place entry", [{ cask: "a", policy: "in-place", stop: { app: "A" } }], /only a restart entry takes/],
    ["a relative argv", [{ ...RESTART, stop: ["quit", "--now"] }], /stop must be/],
    ["an empty argv", [{ ...RESTART, stop: [] }], /stop must be/],
    ["an argv with an empty word", [{ ...RESTART, stop: ["/opt/x", ""] }], /stop must be/],
    ["a relative probe", [{ ...RESTART, probe: ["idle"] }], /probe must be an argv/],
    ["a relative health", [{ ...RESTART, health: ["up"] }], /health must be an argv/],
    ["a bootstrap on a stop", [{ ...RESTART, stop: { launchd: "org.example.a", bootstrap: "/x.plist" } }], /stop must be/],
    ["a relative bootstrap path", [{ ...RESTART, start: { launchd: "org.example.a", bootstrap: "x.plist" } }], /start must be/],
    ["an app name with a quote", [{ ...RESTART, stop: { app: 'A" & do shell script "x' } }], /stop must be/],
    ["a launchd label with a slash", [{ ...RESTART, stop: { launchd: "gui/501/x" } }], /stop must be/],
    ["an unknown key in a form", [{ ...RESTART, stop: { app: "A", force: true } }], /stop must be/],
    ["an unknown key in the entry", [{ ...RESTART, kill: true }], /unknown key kill/],
    ["a tap-qualified cask", [{ cask: "example/tap/a", policy: "wait" }], /cask must be a brew cask token/],
    ['a "*" as the cask', [{ cask: "*", policy: "wait" }], /cask must be a brew cask token/],
    ["an upper-case cask", [{ cask: "Browser", policy: "wait" }], /cask must be a brew cask token/],
    ["a cask with a space", [{ cask: "my browser", policy: "wait" }], /cask must be a brew cask token/],
    ["a timeout over an hour", [{ ...RESTART, timeoutSec: 3601 }], /positive integer of at most 3600/],
    ["a launchd stop with a launchd start that cannot load the job again", [{ ...RESTART, stop: { launchd: "org.example.a" }, start: { launchd: "org.example.a" } }], /launchd stop unloads the job.*"bootstrap"/],
    ["a missing cask", [{ policy: "wait" }], /cask is required/],
    ["the same cask twice", [{ cask: "a", policy: "wait" }, { cask: "a", policy: "in-place" }], /"a" is listed twice/],
    ["a zero timeout", [{ ...RESTART, timeoutSec: 0 }], /positive integer/],
    ["not an array", { cask: "a", policy: "wait" }, /runningApps must be an array/],
    ["a non-object entry", ["a"], /runningApps\[0\] must be an object/],
  ])("%s is refused", (_n, v, err) => {
    // Fails on: the checks in runningApp() (config.ts): a mistake reached the run, where it would quit or leave an app down.
    expect(() => parse(v)).toThrow(err as RegExp);
  });
  test("a cask named in inPlaceCasks and in runningApps with another policy is refused; the same policy, or a * entry, is fine", () => {
    // Fails on: the conflict check (config.ts): one cask had two policies and which one ran depended on the code path.
    expect(() => parse([{ cask: "a", policy: "wait" }], { inPlaceCasks: ["a"] })).toThrow(/"a" is in inPlaceCasks and in runningApps with policy wait/);
    expect(() => parse([{ ...RESTART, cask: "a" }], { inPlaceCasks: ["a"] })).toThrow(/"a" is in inPlaceCasks and in runningApps with policy restart/);
    expect(parse([{ cask: "a", policy: "in-place" }], { inPlaceCasks: ["a"] }).runningApps).toHaveLength(1);
    expect(parse([RESTART], { inPlaceCasks: ["*"] }).runningApps).toHaveLength(1);
    expect(parse([{ cask: "a", policy: "wait" }], { inPlaceCasks: ["*", "b"] }).runningApps).toHaveLength(1);
  });
});

test("canaryOrder and sweepRead come together, on an own check only", () => {
  const parse = (c: object) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", releaseChecks: [{ formula: "gadget", command: ["/c"], ...c }] } }), "h", {});
  expect(parse({ canaryOrder: ["a", "h"], sweepRead: ["/r", "gadget"] }).releaseChecks![0]).toMatchObject({ canaryOrder: ["a", "h"], sweepRead: ["/r", "gadget"] });
  expect(() => parse({ canaryOrder: ["a"] })).toThrow(/canaryOrder and sweepRead/);
  expect(() => parse({ sweepRead: ["/r"] })).toThrow(/canaryOrder and sweepRead/);
  expect(() => parse({ canaryOrder: ["a", "a"], sweepRead: ["/r"] })).toThrow(/lists a host twice/);
  expect(() => parse({ formula: "tailscale", canaryOrder: ["a"], sweepRead: ["/r"] })).toThrow(/not for tailscale|built-in/);
});
