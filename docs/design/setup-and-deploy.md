# Setup and deploy: one core, a Homebrew install, a several-Mac command

Status: draft for review. Nothing here is built. The decisions that need an owner's answer are listed at the end.

oUpdate runs on a Mac as a daily LaunchDaemon (`oupdate host --launchd-plist`). Today a person, or their coding agent, follows the README: clone a release tag, `bun install`, write `config.json` by hand, pick a reviewer model, dry-run, install the plist. This design makes that path one command on one Mac, and one command for several.

Three entry points share one function:

| entry point | who | what it does |
|---|---|---|
| `oupdate setup` | anyone on their own Mac | the core: provider choice, key, `config.json`, reviewer check |
| Homebrew install | one Mac, no coding agent | installs a release, runs `oupdate setup` on the first interactive launch |
| `oupdate deploy` | several Macs, usually driven by an agent | rolls a release to each host over ssh, one at a time, dry-run first, then each host runs its own `setup` |

## 1. The setup core

`oupdate setup [--provider ID] [--model NAME] [--key keychain|env:NAME|file:PATH] [--config FILE] [--dry-run] [--yes]`

It asks only what it cannot read, and writes nothing until the reviewer check has passed.

### 1.1 Steps

1. **Provider choice.** A preset table (section 2.3) lists hosted providers and local servers. A preset gives the base URL, the name of the environment variable the provider's own tools use for the key, and a documentation link. `--provider custom --base-url URL` takes any OpenAI-compatible endpoint. A local preset (a model server on `127.0.0.1`) needs no key.
2. **Model.** Typed or chosen from the preset's short list. Setup does not fetch a model list from the provider: it would send the key before the check has run.
3. **Key.** Read from the source the deployment calls for (1.2). The key is never printed, never passed on a command line, never written to `config.json`. `config.json` names where the key lives.
4. **Reviewer check.** The configured reviewer is run on two bundled updates: one known clean (expect APPROVE) and one known bad (expect FLAG), taken from the project's own evaluation corpus. Any other answer, a timeout, or a refusal to send the key (plain http to a non-loopback host) ends setup with the reason and nothing enabled. The check uses the same adapter the daily run uses, so a pass means the daily run can reach the model.
5. **Write.** `config.json` is written atomically with mode 600, the old file is kept as a backup, and the reviewer block is written only after step 4 passed. `--dry-run` prints the difference and writes nothing.
6. **Next step, printed, not run.** The `oupdate host --launchd-plist ...` command for this host. Installing a LaunchDaemon needs root and stays the owner's step; the guide says so.

Setup is idempotent: running it again shows what would change and keeps a key that still works.

### 1.2 Where the key lives: a LaunchDaemon cannot read a login Keychain

`oupdate host --launchd-plist` prints a **LaunchDaemon** (`/Library/LaunchDaemons`, the `system` domain) that runs as a named user (`UserName`), once a day, whether or not anyone is logged in. Its environment is `HOME` and `PATH` only (`src/host/launchd.ts`). Two facts follow.

- **A key from the environment never reaches the job today.** `apiKeyEnv` names a variable, but the plist sets none. A daily run on a hosted provider has no key; a run on a local model server needs none, which is why existing hosts work.
- **The login Keychain is not readable by that job.** A check on one Mac, with a throwaway keychain file in `/tmp` (created, used and deleted; no real item touched):

  | state | command | result |
  |---|---|---|
  | unlocked | `security find-generic-password -s oupdate-example -a example-user -w KEYCHAIN` | rc 0, value printed |
  | locked, stdin not a tty | the same | rc 152, nothing printed, no prompt, no hang |
  | locked, empty environment (`env -i`) | the same | rc 152, nothing printed |
  | unlocked, empty environment | the same | rc 0, value printed |

  The login keychain is unlocked by a login, and a LaunchDaemon on a headless or just-rebooted Mac has no login: it sees the locked row. The check emulates that state; a true daemon trial needs root and is a step of slice S1 on one host, behind that host's approval, not something this draft ran.

So the key source depends on the deployment, and setup picks it from the plist kind:

| deployment | job kind | key source | what it needs |
|---|---|---|---|
| a Mac someone is logged in on (laptop, desk) | LaunchAgent in the user's `gui` domain | Keychain (`security find-generic-password`) | the job only runs while the user is logged in; setup prints a LaunchAgent plist |
| a headless or always-on Mac, or any host that must run at boot | LaunchDaemon as today | a key file, mode 600, owned by the job's user, named by a new `apiKeyFile` | nothing outside the user's home; no secret in the plist (a plist is mode 644) |
| a local model server | either | none | nothing |
| CI | not a Mac job | `apiKeyEnv`, as today | the workflow's secret |

What this does to the hosts already configured: nothing. `apiKeyEnv` keeps its meaning; `apiKeyKeychain {service, account}` and `apiKeyFile` are new optional keys of the openai reviewer, each refused together with another key source, and `apply/config.ts` and the reviewer-spec validator learn them. An existing `config.json` is untouched until someone runs `setup` on that host, and `setup --dry-run` shows the change first.

Adding a key to the Keychain never puts the value on a command line: `security add-generic-password` without `-w` prompts on the terminal, and setup runs it that way. The key file is created with `umask 077` from the same prompt.

## 2. Depend on the `ai` package, or copy only the record shape

The question from the prior-art read: for linking providers, depend on the Vercel AI SDK (`ai` plus `@ai-sdk/openai-compatible`), or copy only the models.dev `provider.toml` record shape (id, name, npm, env list, API base) for the preset table and keep oUpdate's own transport.

### 2.1 Measurements

Every number below came from a throwaway directory (`/tmp`), Bun 1.4.5, macOS 27.2, no network beyond the registry's package metadata and tarballs, no key. The commands are given so the table can be reproduced.

| measure | value | command |
|---|---|---|
| packages installed | 11 | `mkdir t && cd t && echo '{"name":"smoke","private":true}' > package.json && bun add ai @ai-sdk/openai-compatible` (`ai@7.1.5`, `@ai-sdk/openai-compatible@3.0.105`) |
| `node_modules` size | 24,972 KB (ai 10,428; zod 8,252; provider-utils 2,284; provider 1,592; gateway 1,388) | `du -sk node_modules` and `du -sk node_modules/<pkg>` |
| install scripts in the tree | 0 | `grep -l '"postinstall"\|"preinstall"\|"install"' node_modules/*/package.json node_modules/@*/*/package.json` |
| licenses | Apache-2.0 (ai, provider packages), MIT (zod, eventsource-parser), AFL-2.1 OR BSD-3-Clause (json-schema) | `grep -m1 '"license"' node_modules/<pkg>/package.json` |
| Vercel-specific code in the tree | `@ai-sdk/gateway`, `@vercel/oidc` (a hosted gateway client and its token reader), pulled in by `ai` itself | `grep -A6 '"dependencies"' node_modules/ai/package.json` |
| runtime dependencies of oUpdate today | 0 (`bun.lock` holds only TypeScript and Bun's types) | README, "oUpdate has no runtime dependencies" |
| oUpdate's own reviewer transport | `src/adapters/reviewer/openai.ts` 477 lines; with its config rules and spec validator 752 lines for both reviewer types | `wc -l src/adapters/reviewer/*.ts` |
| release cadence, `ai` | 44 versions in 30 days, 193 in 90 | `curl -s https://registry.npmjs.org/ai`, count `time` entries after the date |
| release cadence, `@ai-sdk/openai-compatible` | 18 in 30 days, 87 in 90 | the same for `@ai-sdk%2fopenai-compatible` |
| Bun smoke: does it run | yes (below) | `bun smoke.ts` |
| smoke: one `generateText` call, local stub | 10 ms; cold import of both packages 33 ms; peak resident memory 62 to 78 MB against 3.3 MB for `bun -e ''` | `/usr/bin/time -l bun smoke.ts`; `bun -e 'const t=performance.now();await import("ai");await import("@ai-sdk/openai-compatible");console.log(performance.now()-t)'` |
| oUpdate's own layers on a real `ai` bump | `ai 7.1.4 -> 7.1.5`: cooldown pass (3.1 days old), advisory pass, prepass pass (no hard signals, 0 soft), LAND | `oupdate review npm ai 7.1.4 7.1.5 --only cooldown,advisory,prepass --state-dir DIR` |

The smoke test (`smoke.ts`, 20 lines) starts `Bun.serve` on `127.0.0.1` with an OS-chosen port that answers `POST /v1/chat/completions` with one choice (`APPROVE`) and records the request; it then calls `generateText` with `createOpenAICompatible({ name, baseURL, apiKey, headers })`. Result: the call returns `APPROVE`, `finishReason: stop`; the stub saw the path `/v1/chat/completions`, `Authorization: Bearer <key>`, the custom header, the model name and `max_tokens: 16`. So `ai` runs under Bun against an OpenAI-compatible base URL with no network. The packages work. The question is whether they are worth being a dependency.

### 2.2 What `ai` would not give, and what it would add

oUpdate's reviewer transport does things the SDK does not: an ordered list of base URLs with failover, retries for a model server that is cold-loading (503, refused connection), `expectHeaders` and `servedByHeader` (a 2xx from the wrong server is not an answer), refusal to send a key over plain http to a non-loopback host, refusal of a response with duplicate JSON keys, and a 120 s cap per call. Each is a security property of a tool whose verdict is the product. Keeping them with the SDK means wrapping its `fetch` for each, so the SDK would be a thin layer under code that is ours anyway.

What it would add is the supply-chain surface of a daily-release package family (about 60 bumps a month for the two packages we would use) inside the one process that turns a diff into a verdict.

### 2.3 How oUpdate would review its own dependency

oUpdate reviews dependency updates, so it would review `ai`. Its own layers do work on a real bump (last row of the table): the cooldown holds a release for two days, the advisory and pre-pass layers pass a clean one. The reviewer layer would read each bump's diff in parts of up to 60,000 characters; `ai` is a 10 MB package. At about 60 bumps a month that is a standing review load, and a bump that passes still lands code in the reviewer's own process. That is the weak point: a compromised release of the transport package sits between the diff and the verdict, so it can make the review of its own next release, or of anything else, say APPROVE. A reviewer that reads the diff cannot be the thing that is in the diff's path. Today the answer is "no runtime dependency, so nothing to review"; adding one turns that into a recurring decision about a package that the reviewer itself runs on.

### 2.4 Recommendation: no dependency; borrow the convention, not the library

Copy only the models.dev record shape for the preset table. This is a borrowed convention, not a library borrow, and the doc says so plainly: no code from `ai` or models.dev is taken, and nothing is installed. The reason is the one in 2.3, plus 2.2: the part we would borrow (a function that posts to a chat-completions URL) is the part we already have and have hardened; the part that is hard to write ourselves (many providers' details) is data, not code, and data is what the preset table borrows.

Preset record (JSON in `assets/providers.json`, one object per provider):

```
{ "id": "example-cloud", "name": "Example Cloud", "apiBase": "https://api.example/v1",
  "env": ["EXAMPLE_API_KEY"], "doc": "https://example.test/docs", "models": ["example-model"] }
```

The file starts with a provenance line (the convention it follows, the date of the shape it was copied from, the licenses of the sources it was checked against) and goes through the project's normal review like any change. A new preset is a data change with a test that each `apiBase` passes the reviewer config rules (`checkBaseUrl`).

Revisit if a provider that is not OpenAI-compatible is wanted (a native Anthropic or Gemini API): the answer is then one more small own adapter type beside `command` and `openai`, with its own tests, not the SDK.

## 3. The several-Mac deploy command

`oupdate deploy --hosts a,b,c --ref TAG [--config FILE] [--dry-run]`

The hosts are ssh names from the caller's `~/.ssh/config` and nothing else: no discovery, no inventory file, no credentials of oUpdate's own. They are visited one at a time in the order given; the first is the canary; a failure stops the run and leaves the later hosts untouched.

Per host, the steps of the existing roll and setup scripts, as one function:

1. **Preflight (read only):** ssh reachable, `bun` present (version printed), the app clone exists or will be created, no `host --apply` run is live (`pgrep`), the ref is a release tag that exists on the remote, the host's current commit is recorded as `before`.
2. **Roll:** `git fetch --tags`, `git reset --hard TAG`, `bun install --frozen-lockfile`. On a failed install the host is put back to `before` and the run stops.
3. **Verify:** `host --apply --dry-run` against the host's own config; the summary lines are printed; `ROLL_OK` or `ROLL_FAIL` per host. On failure the host is left at the new ref for inspection, with the exact revert command (the same command with `before`) printed.
4. **Config (runs before step 3 when given, so a Mac with no config yet is verified against the one it is given):** only with `--config FILE`: the file goes over ssh stdin (never on argv), to a temporary name, validated with `oupdate host --apply --dry-run --config` on the host, then moved into place with a backup. Without it, `config.json` is not touched.
5. **Key:** never copied. The key stays on the host, set up by `oupdate setup` run on that host (by its owner or by the agent through ssh with the key supplied on stdin). The guide states this and why: a secret that travels is a secret that has to be revoked.

`--dry-run` stops after step 1 on every host and prints the plan: per host the current commit, the target, the actions that would run. It is the same read-only preflight the real run starts with, so a plan that prints is a plan that can start.

Limits of the roll (the supported hosts are Macs; the apply check is written so that the scripts sent while it runs do not match its own pattern, which also keeps it correct where `pgrep` does not skip its own ancestors, and when the target is the Mac the command runs on; the verify step's script does match it, but only while its own ssh client is alive, and hosts are rolled one at a time, so no check runs then, and a second deploy on the same Mac at the same moment stops safely with nothing changed): the preflight, the roll's first step and the config step all refuse to start while `host --apply` runs (a run that starts later, inside the `bun install` window, is not stopped: there is no apply lock); a clone with uncommitted changes to tracked files is refused, since the roll resets it hard; there is no overall time limit on a step (the ssh `ConnectTimeout` covers connecting only); and a non-interactive ssh login may not have `~/.bun/bin` or Homebrew on its PATH, so the deploy commands also look there and in `/usr/local/bin`; a `bun` found in none of these is reported as not found (the run stops: it fails closed).

It prints a LaunchDaemon or LaunchAgent plist command per host (section 1.2) and does not install it.

Agent guide: a new README section, "Several Macs", beside "Set up with your agent": the order (`setup` on the first host, `deploy --dry-run`, `deploy` with the first host as canary, the plist step per host by its owner), what the agent may do on its own (everything read-only, the roll, the dry run) and what needs the owner (root steps, the schedule, a key).

## 4. The Homebrew path

Goal: `brew install <tap>/oupdate`, then the first interactive `oupdate` runs `setup`.

| piece | design |
|---|---|
| formula | `oupdate`, in a new tap repository `homebrew-oupdate` of the project's organization; depends on `bun` (a Homebrew core formula); installs the release tarball into `libexec` and a `bin/oupdate` wrapper that does `exec bun libexec/src/cli.ts "$@"`. Zero runtime dependencies (section 2), so the install fetches nothing else |
| first launch | the wrapper runs `oupdate setup` when `~/.config/oupdate/config.json` is missing and stdin is a terminal. `post_install` stays non-interactive; `caveats` says what to run. Nothing is scheduled by the install |
| asset | a release workflow that builds the tarball from the tag, writes `SHA256SUMS`, and publishes a GitHub artifact attestation; the formula pins the tarball URL and its sha256. Today a release is a git tag with no asset |
| upgrades | `brew upgrade oupdate`; the formula bump is a PR in the tap, and oUpdate's own host run reviews it like any other formula update |

What the path needs, listed for the owner and not asked here:

1. **A new third-party tap** (`<org>/oupdate`). A third-party tap needs its owner's one-time approval before any host installs from it.
2. **A public tap repository** under the project's organization.
3. **A release workflow and a signing step** (attestation or a signature key): the first release asset the project publishes.
4. **Only if a cask or `.app` is wanted later:** an Apple Developer ID identity and notarization. This design does not need them: a formula installs a command-line tool and a LaunchDaemon plist is printed, not installed.

### 1.3 The daemon trial (a documented step, not run by the build)

The throwaway-keychain check in 1.2 emulates the locked state. The trial on a real LaunchDaemon needs root on one host and is done by that host's owner, after S1 lands, in this order: (1) `oupdate setup --key keychain` as the job's user; (2) install the printed plist as a LaunchDaemon with `UserName` set to that user and run it once with `launchctl kickstart`; (3) read the job log: the expected result is `api key: Keychain item ... cannot be read (exit 152 ...)`; (4) switch the config to `apiKeyFile` with `oupdate setup --key file:PATH --key-stdin` and kickstart again: the expected result is a review that reaches the model. A different result on step 3 (a daemon that does read the Keychain) changes the table in 1.2, not the code.

## 5. Slices, tests, and what stays outside this design

| slice | content | outward step |
|---|---|---|
| S1 | `setup` core, preset table, `apiKeyKeychain` and `apiKeyFile`, the reviewer check, tests with a local stub server (red-before, one mutant per guard); one daemon-context trial of the Keychain row on one host | the trial needs root on that host |
| S2 | `deploy` and its dry run, tests with a fake ssh | none |
| S3 | release workflow, attestation, formula, tap | creates the tap repository and the first release asset |
| S4 | README: "Several Macs" and the agent guide | none |

Each slice is its own change, gated, read by a second reader, and landed on its own. A slice's tests follow the project's rules: a test names the line that fails, stubs only the edge (the clock, the network, the process spawn), and a bug fix adds the test that was red before.

Out of scope: a GUI, a Windows or Linux install, managing provider accounts or billing, and a model list service.

## Decisions for the owner

1. No `ai` dependency; copy the models.dev record shape for presets (section 2.4). The alternative, depending on the SDK, is measured in 2.1.
2. Key source by deployment (section 1.2): Keychain only for a logged-in Mac under a LaunchAgent, a mode 600 key file for a LaunchDaemon, none for a local server.
3. New optional reviewer keys `apiKeyKeychain` and `apiKeyFile` (existing hosts unchanged).
4. `deploy` never copies a key and never edits a host config unless `--config` is given.
5. The default preset list: six hosted providers and two local servers (the names are chosen in S1).
6. The Homebrew items in section 4 (tap, public repository, release signing); asked as a separate card when S3 starts.
