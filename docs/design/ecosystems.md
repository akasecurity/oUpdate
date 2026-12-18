# Covering more software, package managers and operating systems

Status: proposal, revised 2026-12-18 after a second review and a survey of package firewalls. Research date 2026-12-17; public sources only. Items marked "not verified" were not read.

## Question

oUpdate updates Homebrew, npm, casks, OS updates, Tailscale, agent extensions, container images and apt on Linux
VMs. More ecosystems are coming. What should the unit of support be, how does a new ecosystem get added cheaply,
how is an update tried before it spreads to other hosts, and what should be borrowed instead of built?

## What exists today

- `src/apply/extensions/lane.ts`: a generic apply path (the code calls it a lane; the proposal below uses "lane"
  for a reporting view). An `ExtensionAdapter` supplies inventory, the latest version,
  the update and uninstall commands and the record files; the lane does staging, diff, review, waiver,
  a check after install that the tree hashes to the reviewed candidate, and rollback.
- `src/apply/extensions/spec.ts`: an `ExtensionSpec`, a tool described as data (list file, regex, install path,
  update argv) and run by that lane. Its header cites Renovate's regex manager. Only the npm registry is
  supported (`registry: "npm"`).
- `src/adapters/ecosystem/{npm,pypi}.ts`: registry adapters for versions and artifacts.
- `src/targets/registry.ts`: `TargetPlugin` adds reach kinds, leg kinds and OS names. The README lists reaches
  and legs that parse but are not built yet.
- Rollout order exists for one product: `tailscaleCanaryOrder`, a per-host record of `<host> <version>
  verified|failed`, and keep-previous rollback (`docs/tailscale-upgrades.md`). Soak is `cooldownDays` (default 2) for `review`, `gate`, pins, VM packages and release
  binaries; the `host --apply` brew, npm, cask and extension paths have none.

So the gap is a rollout policy that is not Tailscale-only, a candidate that is identified by its bytes rather than by a
version string (the Tailscale record names a version), and, once a second installer has tested it, a shared
declaration across ecosystems.

## What others do

| Tool | Unit of support | Cost to add one | Staging before rollout | Reuse |
|---|---|---|---|---|
| Renovate (AGPL-3.0) | manager + datasource + versioning modules | a manager directory; or config only with the regex manager and `custom` datasource | `minimumReleaseAge`; the PR's CI | concepts only (AGPL) |
| Dependabot (MIT, Ruby) | per-ecosystem fetch, parse, check, update classes | a whole ecosystem directory | `cooldown`, default 3 days | concepts only |
| topgrade (GPL-3.0) | a step: detect a tool, run its upgrade | tens of lines | none | checklist of managers |
| Homebrew Bundle (BSD-2-Clause) | a Brewfile line | none to add | none | `brew bundle list/dump` as inventory |
| Nix, devbox | a derivation or lock pin | not verified | channels; old generation kept | rollback idea |
| Munki (Apache-2.0) | pkginfo + catalogs + per-client manifests | a pkginfo | promote an item between catalogs | rings idea |
| Installomator (Apache-2.0) | a label (feed URL, signing team id) | about 5 lines of data | none | label table as data |
| Apple declarative software update | target version and build, deadline | MDM required | build seeding, per-group dates | vocabulary |
| winget (MIT) | a manifest in a validated repo | a PR | validation pipeline | model only |
| osquery / Fleet | an inventory table / maintained-app JSON | C++ table / JSON | not verified | pattern only: Fleet's `ee/` (maintained-app JSON included) has a subscription licence; osquery files are Apache-2.0 or GPL-2.0 |
| Chef Habitat (Apache-2.0) | a package promoted through channels | a plan | channels | promotion idea |
| fwupd / LVFS | a firmware remote | not verified | a separate testing remote | testing-feed idea |

Sources: docs.renovatebot.com (modules/manager, modules/datasource, configuration-options#minimumreleaseage);
github.com/dependabot/dependabot-core; docs.github.com Dependabot options reference; github.com/topgrade-rs/topgrade
(CONTRIBUTING.md); docs.brew.sh/Brew-Bundle-and-Brewfile; github.com/munki/munki wiki; github.com/Installomator;
github.com/apple/device-management (`softwareupdate.enforcement.specific`); learn.microsoft.com winget upgrade;
github.com/fleetdm/fleet (LICENSE, ee/maintained-apps); github.com/habitat-sh/habitat; fwupd `lvfs-testing.conf`.
Not verified: Kandji, Flatpak, Ansible `serial`, nixpkgs-update, unattended-upgrades licence, osquery table
specs, AutoPkg recipe licences.

Patterns that recur:

1. Tools that cover many ecosystems split the work (where versions come from, what the files look like, how to
   compare, how to apply). oUpdate has most of these seams already.
2. The cheapest additions are data (labels, manifests, recipes, regex plus a custom datasource). Code per ecosystem
   stays cheap only when it just shells out, and then there is no review, staging or rollback.
3. Staging is almost always "promote a named state" (catalogs, channels, a testing remote, per-group dates), plus a
   soak measured in days since release.
4. None of the surveyed tools tries an update on a replica first, except by running a repository's CI (Renovate,
   Dependabot) or building in a sandbox (Nix). Fleet-management tools put early hosts on a testing state (Munki testing catalog, LVFS testing remote, Habitat channel); a
   per-host canary order is oUpdate's own Tailscale design.
5. Verify-after and keep-previous separate fleet tools from "run the upgrade command" tools.

## What package firewalls add

Package firewalls and age gates (Sonatype Repository Firewall, JFrog Curation, Cloudsmith, Socket, Aikido Safe Chain,
Chainguard Libraries, and the minimum-age settings of pnpm, npm, Renovate and Dependabot) were surveyed layer by layer.
Evidence that a firewall admits an artifact is not evidence that it works on a host, and release age alone proves
neither. The evidence is a mix of pages read in full and search summaries; a claim known only from a search summary is
marked (search).

- Admit. Some hide young releases, some block a request, others delay a proposal; exceptions and failure behaviour
  vary (Sonatype fails closed; Socket fails open by default (search); Cloudsmith's cooldown does nothing when age
  data is missing). Some exempt security fixes from the age gate (Dependabot, Safe Chain); npm does not. oUpdate
  keeps its existing cooldowns and proposes no new enforced age gate.
- Ecosystem coverage. The reviewed products document specific supported formats. No documented way for a user to add
  an ecosystem, and no first-host promotion or per-host digest approval, were found in the material examined. A
  format list does not prove how a product is built, or rule out plugins. Data-driven additions have precedent
  elsewhere (Installomator labels, Renovate custom datasources).
- Staged policy. JFrog `dry_run` (search), Sonatype Audit Only (search) and Cloudsmith's simulation API (search) run a policy
  without enforcing it. Proposed: a simulation mode for oUpdate where its inputs permit; inventory-only reporting
  cannot give a verdict without scan evidence.
- Promote. Fleet tools promote a named state (Munki catalogs, Habitat channels, the LVFS testing remote, Apple's
  per-group dates). In the material examined, none of the firewalls describes a first-host or canary step.
- Digest-bound approval. Waivers in the examined documents key on name, version or pattern. Chainguard and Google
  (search) bind provenance to what they build, which is supply-side signing, not per-host approval. Not confirmed
  for Sonatype, JFrog and Socket.
- Host state and recovery. Nix generations, Munki and MDM compliance reporting and the Tailscale rollback are
  precedents. The examined firewalls gate requests, not what a host has installed.

Sources: help.sonatype.com (firewall quarantine); docs.jfrog.com (on-demand curation, compliant version selection);
docs.socket.dev (Socket Firewall); github.com/AikidoSec/safe-chain; docs.cloudsmith.com (cooldown policy);
chainguard.dev/docs (Libraries); cloud.google.com Assured Open Source Software (search summary only); pnpm.io
settings; docs.npmjs.com config; docs.renovatebot.com; docs.github.com Dependabot options reference. Several
Sonatype, JFrog, Socket and Cloudsmith pages were known only from search summaries.

## Proposal

### 1. Unit of support: a product, reported by lane

Keep six parts: inventory (what is installed), candidates (newest version, its release time and the bytes it
resolves to), evidence (what the reviewer reads), apply, verify (a command the product defines) and recovery (rollback, or
"cannot roll back"). A lane is one ecosystem on one host class, and it is a reporting view over these parts, not the
unit of rollout: whether an update can be tried ahead differs per ecosystem and per product, so rollout follows the
product and its candidate (section 3).

Separate what a product needs from which hosts receive it. What a product needs (its source, how a candidate is
compared, the installer, the probes, the recovery) is reusable and public. Which hosts receive it (eligibility,
approval, order) is private to each deployment. `ExtensionAdapter` covers inventory, the candidate version and apply
with rollback for extension-style lanes (the lane itself diffs and reviews the tree); `ExtensionSpec` is the same
thing as data. A release time, the resolved bytes and a product-defined verify command would be new.

### 2. Adding an ecosystem: three tiers

This section is a proposal; the joint review did not decide it (see the open decisions).

- Tier 0, report only: inventory, newest version and release time, no apply. Data (a list command, a JSON path, an
  optional vendor feed) or a coded collector. The host report shows it; the host is never changed.
- Tier 1, declarative apply: tier 0 plus install and verify commands, blocking processes and a signature
  expectation. The reviewer reads whatever evidence exists and holds when there is none. This extends `ExtensionSpec`
  with those fields and a registry other than npm; the shared format is standardised only after a second,
  different installer has tested it (section 4).
- Tier 2, code adapter: only for ecosystems with their own artifact format or rollback (npm, brew, apt, container
  images, OS updates, Tailscale).

A product with no evidence source and no verify command never leaves tier 0. This rule is a recommendation, not
something taken from a surveyed tool. Each new product starts report-only, but apply for a product is not blocked on
finishing the reporting of every other one.

### 3. Testing before rollout: bind by bytes, promote from one verified host

Bind the scan, the first host's result and any approval for risky per-host work to the same immutable payload: its
digest, or the verified resolved set including dependencies. A version string alone lets a replacement under the same
version through. The bytes are checked again at install; if the installer may fetch other bytes, apply is held.
oUpdate still follows the latest stable version and does not silently fall back to an older one.

Promotion: one representative verified host per compatible build, then the eligible peers. A peer that is
independent and offline before the start does not block the others; a failed or unresolved install or rollback stops
promotion until it is reconciled. Each host's record names the digest or resolved set and `verified|failed`, with a
product-defined verify command. Strict one-at-a-time order stays for network-access software (Tailscale) and for OS
updates, which go one host at a time against an exact build. For ordinary software
the Tailscale rule that a host proceeds only when every earlier host verified is not carried over.

The release-age soak (`cooldownDays`) is unchanged, and no new enforced age gate is proposed. During the pilot, record what an age rule would have held (security fixes included) and
measure the benefit and the delay before enforcement is considered; when scan evidence is unavailable, the candidate is
held and the report says so. A throwaway test member (a VM or container) is added only where a copy is cheap and the
product's apply is destructive. Nothing surveyed supports full replica testing of macOS
updates, so none is planned.

### 4. Borrow or reuse

- Data: Installomator labels (app, vendor feed, signing team id; Apache-2.0: keep the licence and NOTICE text, mark changes), Homebrew JSON and cask
  metadata, endoflife.date (MIT) for "is this line still supported", OSV (already used) and scanners (osv-scanner,
  Trivy, Syft, Grype; Apache-2.0) for advisories and image inventory.
- Ideas only: Renovate (AGPL-3.0), topgrade (GPL-3.0), Fleet's `ee/` code (subscription licence), Munki catalogs,
  Habitat channels, Apple's declarative update vocabulary.
- Proven tools for inventory, resolution, scanning and install are reused wherever they meet the contract in
  section 3.
- Build ourselves: the candidate identity (bytes), promotion and recovery connected in one place, the per-host
  record and the reviewer. Apply goes through existing installers where they meet the contract. No surveyed tool
  combines review evidence, per-host approval and promotion from a first host. A shared declaration format is standardised only after a second, different installer
  has tested it.

## Recommendation and cost

Prove safe rollout first, as a pilot: two products through one existing reversible installer on two disposable hosts,
with oUpdate's existing apply path the only thing that changes a host and behaviour on the real hosts unchanged. Reuse what the reviewed products
share, and connect candidate identity, promotion and recovery in oUpdate.

Estimated cost: 6 to 11 engineering days for two products on two disposable hosts, with the tests simulating
a third, offline peer on that two-host pilot; 9 to 17 days cumulative with a second, different installer, plus 3 to 5
only if shared storage or approval integration has to be built. OS implementation (5 to 10 days) and converting the
existing hosts are excluded. The pilot measures: changed bytes blocked, recovery after an interruption, health of
dependent software, the effort for the second product, and what an age rule would have held.

## Open decisions

Which of three to take:

1. Prove rollout first (recommended, above).
2. Map coverage first: what inventory tools do first; 3 to 5 days; it proves nothing about rollout.
3. Keep the proposal in the previous version of this note. It is not supported: it carried the Tailscale
   every-earlier-host rule to all software and bound a version string only.

Options 1 and 2 change no existing host, and both keep per-host approval for risky work.

Also open: whether to adopt the three tiers of section 2, or to add ecosystems one adapter at a time as now.
