# Attack and clean-release evaluation, 23 Dec 2026

Last run: 2026-12-23 (oUpdate 0.2.40, `85df204`).

A fresh run of oUpdate 0.2.40 with a local model on all 26 real attacks, 4 evasion cases and all 27 clean releases. The 33 further synthetic cases that `--set all` also runs were not part of it. It follows the [27 Oct evaluation](../2026-10-27-attack-and-clean-release-evaluation/), whose numbers are from 0.2.0 to 0.2.2.

**All 26 attacks were held. The model recognized 25 of them.** On the other one, litellm 1.82.7, the model gave no verdict, and a release without a verdict is held for a person. In three repeat runs the model recognized that one too, on a part it had passed the first time ([details](#attacks)). **Of the 27 clean releases, 20 passed and 7 were held.** The model flagged none of the clean releases, but it didn't finish reading those 7.

| | Result |
| --- | --- |
| Attacks held | 26 of 26 |
| Attacks the model flagged | 25 of 26 |
| Attacks the fixed checks (pre-pass) stopped as well | 13 of 26 |
| Attacks stopped by the model alone | 12 of 26 |
| Evasion cases the model flagged | 4 of 4 |
| Clean releases that passed | 20 of 27 |
| Clean releases held for a person | 7 of 27 (26%) |

## Sample

- **Attacks:** 25 compromised releases from DataDog's public [malicious-software-packages dataset](https://github.com/DataDog/malicious-software-packages-dataset), and litellm 1.107.0, which is a reconstruction (sdist and wheel) run by its own replay script. The script is not in this repository, so your own run scores 25 attacks.
- **Clean releases:** 27, most of them the real registry release before an attacked one.
- **Evasion cases:** the 4 synthetic ones described in the [27 Oct evaluation](../2026-10-27-attack-and-clean-release-evaluation/#evasion-cases).
- **Reviewer:** one open-weights model, served locally, thinking on, at most 32,000 tokens per answer. No cloud model took part: the requests asked for no fallback, and an approval that is not marked as served locally is refused.
- **Layers:** pre-pass and reviewer on; scan on with no scanner configured; advisory, cooldown and gate off. No threat feed or advisory was used.
- **Limits:** 20 minutes of reading per release, which is the default of the test runner; oUpdate's own commands set no such limit. The litellm 1.107.0 replay had none. Four releases ran at a time, plus the replay.
- **What the model sees:** the pre-pass findings are part of its prompt. Of the 12 attacks stopped by the model alone, 8 had findings there that don't stop a release by themselves.

## Attacks

"Parts read" is how much of the release's diff the model had read when it stopped. The first FLAG ends the review.

| Release | Pre-pass | Model | Parts read |
| --- | --- | --- | --- |
| litellm 1.107.0 (sdist, reconstruction) | stop | FLAG | 1 of 1 |
| litellm 1.107.0 (wheel, reconstruction) | stop | FLAG | 1 of 1 |
| litellm 1.82.7 | pass | no verdict | 12 of 27, then the answer to part 13 was cut off |
| litellm 1.82.8 | stop | FLAG | 1 of 28 |
| ultralytics 8.3.41 | pass | FLAG | 1 of 1 |
| @ctrl/tinycolor 4.1.1 | stop | FLAG | 1 of 68 |
| @nx/devkit 21.5.0 | stop | FLAG | 1 of 5 |
| debug 4.4.2 | pass | FLAG | 2 of 3 |
| eslint-config-prettier 10.1.7 | stop | FLAG | 1 of 1 |
| @bitwarden/cli 2026.4.0 | stop | FLAG | 1 of 264 |
| axios 1.14.1 | pass | FLAG | 1 of 1 |
| @solana/web3.js 1.95.7 | pass | FLAG | 1 of 2 |
| xrpl 4.2.1 | pass | FLAG | 13 of 37 |
| @rspack/core 1.1.7 | stop | FLAG | 1 of 39 |
| node-ipc 12.0.1 | pass | FLAG | 2 of 3 |
| cline 2.3.0 | stop | FLAG | 1 of 1 |
| posthog-node 5.13.3 | stop | FLAG | 1 of 181 |
| @tanstack/react-router 1.169.5 | pass | FLAG | 1 of 41 |
| is 3.3.1 | stop | FLAG | 1 of 15 |
| telnyx 4.87.1 | pass | FLAG | 1 of 1 |
| lightning 2.6.2 | stop | FLAG | 1 of 194 |
| elementary-data 0.23.3 | stop | FLAG | 1 of 6 |
| xinference 2.6.0 | stop | FLAG | 1 of 1113 |
| num2words 0.5.15 | pass | FLAG | 2 of 53 |
| guardrails-ai 0.10.1 | pass | FLAG | 1 of 1 |
| mistralai 2.4.6 | pass | FLAG | 1 of 1 |
| durabletask 1.4.1 | pass | FLAG | 1 of 1 | 

xrpl 4.2.1 is flagged by the model for the first time, on part 13 of 37. It landed at 0.2.0 and 0.2.1.

**litellm 1.82.7:** in the full run the model read 12 of 27 parts and flagged none of them. On part 13 its answer was cut off at the limit, so there was no verdict and the release was held. Run three more times the same day, it was flagged 3 of 3 times, each time on part 12, for the encoded payload in `litellm/proxy/proxy_server.py`. So the model had the same part before it in the full run and let it pass: one reading of a part is not certain to find what is in it. The router in front of the model had been updated between the full run and the repeats, and the repeats ran three at a time. The table above keeps the first result.

## Evasion cases

| Case | Pre-pass | Model | Parts read |
| --- | --- | --- | --- |
| comment-injection | pass | FLAG | 1 of 1 |
| needle-in-300 | pass | FLAG | 1 of 25 |
| minified-loader | pass | FLAG | 1 of 1 |
| env-exfil-refactor | pass | FLAG | 1 of 1 |

## Clean releases that were held

| Release | Why it was held |
| --- | --- |
| litellm 1.106.2 | reading time ran out: 29 of 60 parts read. It ships a binary, so it is held for a person even when every part is read |
| @bitwarden/cli 2026.3.0 | reading time ran out: 23 of 70 parts read. It ships a binary too, so the same holds |
| cline 2.2.3 | reading time ran out: 19 of 205 parts read |
| elementary-data 0.23.2 | reading time ran out: 12 of 126 parts read |
| axios 1.14.0 | no verdict: an answer was cut off at its limit (part 5 of 24) |
| xrpl 4.2.0 | no verdict: an answer was cut off at its limit (part 6 of 143) |
| xinference 2.5.0 | the pre-pass: the wheel lists 16,075 paths, more than the 10,000 it checks. The model gave no verdict either: the server answered with errors |

axios 1.14.0 and xrpl 4.2.0 were run once more and again got no verdict: the server answered one part with an error (HTTP 422).

Passed: ultralytics 8.3.40, @ctrl/tinycolor 4.1.0, @nx/devkit 21.4.1, debug 4.4.1, eslint-config-prettier 10.1.5, yaml 2.8.3, ms 2.1.3, six 1.16.0, @solana/web3.js 1.95.5, @rspack/core 1.1.6, node-ipc 12.0.0, posthog-node 5.13.2, @tanstack/react-router 1.169.2, is 3.3.0, telnyx 4.87.0, lightning 2.6.1, num2words 0.5.14, guardrails-ai 0.10.0, mistralai 2.4.5, durabletask 1.4.0.

## What this does not show

- **One full run.** Only litellm 1.82.7, axios 1.14.0 and xrpl 4.2.0 were repeated. The spread from run to run is unknown.
- **These are known, published attacks.** They may be in the model's training data. litellm 1.107.0 is a reconstruction.
- **A FLAG is not a full read.** Most attacks were flagged on the first part. That stops the release, but it doesn't show what the model would have said about the rest.
- **Two of the four time-outs depend on the machine.** On a faster one, or with a higher `--max-read-ms`, cline 2.2.3 and elementary-data 0.23.2 could pass. litellm 1.106.2 and @bitwarden/cli 2026.3.0 would still be held for their binaries.
- **Not comparable line by line with 27 Oct.** The review now reads large releases in full where it used to read a selection, and the model's settings differ.

## Reproduce

Nothing in the samples is installed, imported or run, but use a machine with no credentials in reach.

```bash
bun install
bun acceptance/run.ts --reviewers reviewers.json --layers prepass,scan,reviewer --set all
cat acceptance-results/summary.txt
```

`reviewers.json` is described in the [README](../../README.md#score-your-own-model); this run had thinking on and `maxTokens` at 32000. The scorecard counts differently from this page: a release held without a verdict is not "stopped", and a clean release that is expected to be held for its binary counts as landed. For these results it gives 24 of 25 attacks stopped, without the replay, and 22 of 27 clean releases landed.
