// The grant for the OS-update step's privileged helper (scripts/os-update): printed by `oupdate os-update-grant`, never installed by oUpdate.
// Files: the helper's allow-list of labels, its owner file (the volume owner's account name), the helper, a sudoers file with exact commands (one install line per label, one authrestart line, no
// wildcard) and a short install script pinned by a hash of the four files it installs from. Reads and prints; writes nothing, needs no root.

import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { renderGrant, type GrantFile } from "./firewall.ts";
import { LABEL_OK, OS_HELPER, USER_NAME } from "./osupdate.ts";

export const OS_CONF = "/private/etc/os-update.conf";
/** One line: the volume owner's account name, read by the helper (never an argument): the account whose password authenticates the install. */
export const OS_OWNER = "/private/etc/os-update.owner";
export const OS_SUDOERS = "/etc/sudoers.d/os-update";
export { renderGrant };

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
/** A command argument as sudoers reads it: a space is escaped; the label pattern allows no other character sudoers treats specially. */
const sudoersArg = (s: string) => s.replace(/ /g, "\\ ");

/** The files of the grant for these labels and this account. */
export function osGrantFiles(labels: string[], o: { user: string; owner: string; helper: string }): GrantFile[] {
  if (!USER_NAME.test(o.user)) throw new Error(`user ${JSON.stringify(o.user)} must be one lower-case account name (letters, digits, "_" and "-")`);
  if (!USER_NAME.test(o.owner)) throw new Error(`owner ${JSON.stringify(o.owner.slice(0, 40))}: the volume owner (osUpdate.volumeOwner) must be one lower-case account name (letters, digits, "_" and "-")`);
  const uniq = [...new Set(labels)];
  if (!uniq.length) throw new Error("no update labels to grant: name them in osUpdate.allowLabels or in a go-ahead's labels (the grant takes no wildcard)");
  if (uniq.length > 8) throw new Error(`${uniq.length} labels: the grant takes at most 8`);
  for (const l of uniq) if (!LABEL_OK.test(l)) throw new Error(`label ${JSON.stringify(l.slice(0, 60))} may hold only letters, digits, space and . _ + -`);
  const conf = uniq.map((l) => `${l}\n`).join("");
  const rows = [...uniq.map((l) => `${OS_HELPER} install ${sudoersArg(l)}`), `${OS_HELPER} authrestart`];
  const ownerText = `${o.owner}\n`;
  const sudoers = `${o.user} ALL=(root) NOPASSWD: ${rows.join(", ")}\n`;
  const staged = `${OS_SUDOERS}.new`;
  // The same listing the script takes: `shasum -a 256 <conf> <owner> <helper> <staged>`, hashed once more.
  const listing = [[OS_CONF, conf], [OS_OWNER, ownerText], [OS_HELPER, o.helper], [staged, sudoers]].map(([p, t]) => `${sha(t!)}  ${p}\n`).join("");
  const script = [
    "#!/bin/bash",
    "set -eu",
    `N=${staged}`,
    `H=${OS_HELPER}`,
    `C=${OS_CONF}`,
    `O=${OS_OWNER}`,
    // Before anything is read or run: the three files, their directory and its parent are already root-owned and not group- or world-writable, and none is a symlink.
    `for p in $C $O $H $N ${dirname(OS_HELPER)} ${dirname(dirname(OS_HELPER))}; do`,
    `  [ -n "$(/usr/bin/find $p -maxdepth 0 ! -type l -user root ! -perm -g+w ! -perm -o+w 2>/dev/null)" ] || { echo "os-update-grant: $p is a symlink, not owned by root, or writable by its group or others" >&2; exit 3; }`,
    "done",
    `[ "$(/usr/bin/shasum -a 256 $C $O $H $N|/usr/bin/shasum -a 256|/usr/bin/cut -c1-64)" = ${sha(listing)} ] || exit 2`,
    "/usr/sbin/visudo -c -q -f $N",
    "/bin/chmod 440 $N",
    "/bin/chmod 755 $H $C $O",
    // The grant goes live last.
    `/bin/mv $N ${OS_SUDOERS}`,
  ].join("\n") + "\n";
  return [
    { path: OS_CONF, text: conf },
    { path: OS_OWNER, text: ownerText },
    { path: OS_HELPER, text: o.helper },
    { path: staged, text: sudoers },
    { path: "install script", text: script },
  ].map((f) => ({ ...f, sha256: sha(f.text) }));
}
