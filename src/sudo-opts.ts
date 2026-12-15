// sudo's option table, shared by every reader of a sudo line (the install-closure readers and the shell reader in shell-classes.ts).
// sudo's options, read once for every reader (getopt_long): a short cluster runs to the first letter that takes a value, which is the rest of the word
// (`-uroot`, `-ua root` is -u with the value a) or the next word; a long name may be any unique prefix of the table (`--us`, `--login`), with `=value`
// attached. An ambiguous prefix is read as no value (the next word then stays a possible command: it holds more). The value letters and names are
// sudo's documented synopsis; this host's sudo accepts -T -U -D -C -p -h and the long user, group, host, prompt, close-from, chdir, other-user and
// command-timeout, and prints usage for -a -c -r -t and their long names (not built in).
export const SUDO_SHORT_VALUE: Record<string, string> = { a: "auth-type", c: "login-class", C: "close-from", D: "chdir", g: "group", h: "host", p: "prompt", R: "chroot", r: "role", T: "command-timeout", t: "type", U: "other-user", u: "user" };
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
