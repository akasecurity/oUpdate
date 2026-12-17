# Covering more software, package managers and operating systems

Status: proposal. Research date 2026-12-17; public sources only. Items marked "not verified" were not read.

## Question

oUpdate updates Homebrew, npm, casks, OS updates, Tailscale, agent extensions, container images and apt on Linux
VMs. More ecosystems are coming. What should the unit of support be, how does a new ecosystem get added cheaply,
how is each update tried before it reaches every host, and what should be borrowed instead of built?

## What exists today

- `src/apply/extensions/lane.ts`: a generic lane. An `ExtensionAdapter` supplies inventory, the latest version,
  the update and uninstall commands and the record files; the lane does staging, diff, review, waiver,
  a check after install that the tree hashes to the reviewed candidate, and rollback.
- `src/apply/extensions/spec.ts`: an `ExtensionSpec`, a tool described as data (list file, regex, install path,
  update argv) and run by that lane. Its header cites Renovate's regex manager. Only the npm registry is
  supported (`registry: "npm"`).
- `src/adapters/ecosystem/{npm,pypi}.ts`: registry adapters for versions and artifacts.
- `src/targets/registry.ts`: `TargetPlugin` adds reach kinds, leg kinds and OS names. The README lists reaches
  and legs that parse but are not built yet.
- Rollout order exists for one lane: `tailscaleCanaryOrder`, a per-host record of `<host> <version>
  verified|failed`, and keep-previous rollback (`docs/tailscale-upgrades.md`). Soak is `cooldownDays` (default 2) for `review`, `gate`, pins, VM packages and release
  binaries; the `host --apply` brew, npm, cask and extension lanes have none.

So the gap is a shared declaration across ecosystems and a rollout policy that is not Tailscale-only.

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

## Proposal

### 1. Unit of support: a lane

A lane is one ecosystem on one host class, declared with five parts: inventory (what is installed), candidates
(newest version and its release time), evidence (what the reviewer reads), apply (install, verify, rollback or
"cannot roll back") and policy (cooldown days, rollout order, soak, approvals). Canary order is a policy of the lane,
not a separate kind of unit, because whether an update can be tried ahead differs per ecosystem. `ExtensionAdapter`
covers inventory, the candidate version and apply with rollback for extension-style lanes (the lane itself diffs
and reviews the tree); `ExtensionSpec` is the same thing as data. A release time and a lane-defined verify command
would be new.

### 2. Adding an ecosystem: three tiers

- Tier 0, report only: inventory, newest version and release time, no apply. Data only: a list command, a JSON path,
  an optional vendor feed. The host report shows it; the host is never changed.
- Tier 1, declarative apply: tier 0 plus install and verify commands, blocking processes and a signature
  expectation. The reviewer reads whatever evidence exists and holds when there is none. This extends `ExtensionSpec`
  with those fields and a registry other than npm.
- Tier 2, code adapter: only for ecosystems with their own artifact format or rollback (npm, brew, apt, container
  images, OS updates, Tailscale).

A lane with no evidence source and no verify command never leaves tier 0. This rule is a recommendation, not
something taken from a surveyed tool.

### 3. Testing before rollout: canary host first

Generalise the Tailscale mechanism to every lane: an ordered host list, a record per host of the exact version and
`verified|failed`, a lane-defined verify command, and a rule that a host proceeds only when every earlier host
verified that exact version. Keep two soaks apart: time since release (`cooldownDays`) and time since the canary
verified. A throwaway test member (a VM or container) is added only where a copy is cheap and the lane is
destructive. OS updates go one host at a time against an exact build, since they cannot be rolled back. Nothing
surveyed supports full replica testing of macOS updates, so none is planned.

### 4. Borrow or reuse

- Data: Installomator labels (app, vendor feed, signing team id; Apache-2.0: keep the licence and NOTICE text, mark changes), Homebrew JSON and cask
  metadata, endoflife.date (MIT) for "is this line still supported", OSV (already used) and scanners (osv-scanner,
  Trivy, Syft, Grype; Apache-2.0) for advisories and image inventory.
- Ideas only: Renovate (AGPL-3.0), topgrade (GPL-3.0), Fleet's `ee/` code (subscription licence), Munki catalogs,
  Habitat channels, Apple's declarative update vocabulary.
- Build ourselves: the lane declaration, the per-host record and rollout order, the reviewer, apply and rollback.
  No surveyed tool combines review evidence, per-host approval and canary order.

## Open decisions

1. Adopt the lane with tiers as the unit (this proposal), or add ecosystems one adapter at a time as now.
2. Canary-first as the default policy of every lane, or only where a lane opts in.
3. Whether tier 0 report-only lanes ship before any new apply lane.
