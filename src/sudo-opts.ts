// sudo's option table, shared by every reader of a sudo line (the install-closure readers and the shell reader in shell-classes.ts).
// sudo's options, read once for every reader (getopt_long): a short cluster runs to the first letter that takes a value, which is the rest of the word
// (`-uroot`, `-ua root` is -u with the value a) or the next word; a long name may be any unique prefix of the table (`--us`, `--login`), with `=value`
// attached. An ambiguous prefix is read as no value (the next word then stays a possible command: it holds more). The value letters and names are
// sudo's documented synopsis; this host's sudo accepts -T -U -D -C -p -h and the long user, group, host, prompt, close-from, chdir, other-user and
// command-timeout, and prints usage for -a -c -r -t and their long names (not built in).
import { table } from "./table.ts";
export const SUDO_SHORT_VALUE: Record<string, string> = table<Record<string, string>>({ a: "auth-type", c: "login-class", C: "close-from", D: "chdir", g: "group", h: "host", p: "prompt", R: "chroot", r: "role", T: "command-timeout", t: "type", U: "other-user", u: "user" });
const SUDO_LONG_VALUE = Object.values(SUDO_SHORT_VALUE);
const SUDO_LONG_OTHER = ["askpass", "background", "bell", "edit", "help", "list", "login", "no-update", "non-interactive", "preserve-env", "preserve-groups", "remove-timestamp", "reset-timestamp", "set-home", "shell", "stdin", "validate", "version"];
export function sudoOpt(w: string): { kind: "none" | "next" | "attached"; name?: string } {
  if (!w.startsWith("-") || w === "-" || w === "--") return { kind: "none" };
  if (w.startsWith("--")) {
    const eq = w.indexOf("=");
    const n = w.slice(2, eq < 0 ? undefined : eq);
    const all = [...SUDO_LONG_VALUE, ...SUDO_LONG_OTHER];
    const hit = all.includes(n) ? [n] : all.filter((x) => x.startsWith(n));
    const name = hit.length === 1 ? hit[0] : undefined;
    if (!name) return { kind: "none" };
    return SUDO_LONG_VALUE.includes(name) ? { kind: eq < 0 ? "next" : "attached", name } : { kind: "none", name };
  }
  for (let c = 1; c < w.length; c++) {
    const name = SUDO_SHORT_VALUE[w[c]!];
    if (name) return { kind: c + 1 < w.length ? "attached" : "next", name };
  }
  return { kind: "none" };
}
// The sudo option whose value is where the command is looked up (-R DIR, -D DIR): an unresolved value there is no harmless word.
export const sudoLookupDir = (w: string): boolean => {
  const o = sudoOpt(w);
  return o.kind === "next" && (o.name === "chroot" || o.name === "chdir");
};
// The same option with its value attached to the word (`-R"$x"`, `--chroot=$x`): the word itself holds the value.
export const sudoLookupDirAttached = (w: string): boolean => {
  const o = sudoOpt(w);
  return o.kind === "attached" && (o.name === "chroot" || o.name === "chdir");
};
// The value of that option as the word gives it: the next word's place (`next`), or the text attached to the option word (`-Rd`, `-nD/x`, `--chroot=d`). The value of -R is the root the
// command is looked up under, so one that is not an absolute literal path is a directory of the package or one an expansion builds, and the command word cannot be named (the same rule as
// env -P). The value of -D is the directory it runs in; the command is still found on the path, so a literal -D value is no lookup directory, and only an expansion in it is unresolved.
export function sudoLookupValue(w: string): { name: "chroot" | "chdir"; kind: "next" } | { name: "chroot" | "chdir"; kind: "attached"; text: string } | undefined {
  const o = sudoOpt(w);
  if (o.kind === "none" || (o.name !== "chroot" && o.name !== "chdir")) return undefined;
  if (o.kind === "next") return { name: o.name, kind: "next" };
  if (w.startsWith("--")) return { name: o.name, kind: "attached", text: w.slice(w.indexOf("=") + 1) };
  for (let c = 1; c < w.length; c++) if (SUDO_SHORT_VALUE[w[c]!]) return { name: o.name, kind: "attached", text: w.slice(c + 1) };
  return undefined;
}
/** Is this value (as the reader sees it: its text, and whether it is a plain literal) one the reader cannot name a lookup directory from? */
export const sudoValueUnresolved = (name: "chroot" | "chdir", text: string, plain: boolean): boolean => !plain || (name === "chroot" && !text.startsWith("/"));
// sudo -s / --shell and -i / --login run a shell: with no command it reads its standard input, with one it runs the command as shell text. The letters s and i count while no value letter
// came before them in the cluster (`-sH`, `-Es`; in `-us` the s is the value of -u).
export function sudoShellFlag(w: string): boolean {
  if (!w.startsWith("-") || w === "-" || w === "--") return false;
  if (w.startsWith("--")) {
    const name = sudoOpt(w).name; // shell or login, spelled out or as a prefix no other long name shares
    return name === "shell" || name === "login";
  }
  for (let c = 1; c < w.length; c++) {
    if (SUDO_SHORT_VALUE[w[c]!]) return false;
    if (w[c] === "s" || w[c] === "i") return true;
  }
  return false;
}
