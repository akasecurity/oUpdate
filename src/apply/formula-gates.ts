// Deterministic checks on a third-party tap's formula, ported from the previous updater. They run
// before any reviewer call: each one that fails is a FLAG that names the reason.

/**
 * Top-level download urls of a formula: every `url "…"` / `url('…')` line outside resource,
 * patch, head and livecheck blocks (on_macos / on_arm blocks count: per-architecture formulae
 * declare their urls there).
 */
export function formulaUrls(text: string): string[] {
  const opens = (l: string) => /(^|\s)do(\s*\|[^|]*\|)?\s*$/.test(l);
  const out: string[] = [];
  let skip = 0;
  for (const l of text.split("\n")) {
    if (skip > 0) {
      if (opens(l)) skip++;
      else if (/^\s*end(\s|$)/.test(l)) skip--;
      continue;
    }
    if (/^\s*(resource|patch|head|livecheck)([\s(]|$)/.test(l) && opens(l)) {
      skip = 1;
      continue;
    }
    const m = l.match(/^\s*url[\s(]+["']([^"']*)["']/);
    if (m?.[1]) out.push(m[1]);
  }
  return out;
}

/** Where a url's bytes come from: github.com/<owner>/<repo> for GitHub, else <host>/<first path segment>. */
export function urlOrigin(url: string): string {
  let u = url.includes("://") ? url.slice(url.indexOf("://") + 3) : url;
  u = u.split("?")[0]!;
  const slash = u.indexOf("/");
  const host = (slash < 0 ? u : u.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? "" : u.slice(slash + 1);
  if (host === "github.com" || host === "www.github.com" || host === "codeload.github.com") {
    // As the bash's parameter expansion: with no second segment, the owner doubles as the repo.
    const owner = path.split("/")[0]!;
    const rest = path.includes("/") ? path.slice(path.indexOf("/") + 1) : path;
    const repo = rest.split("/")[0]!;
    return `github.com/${owner}/${repo.replace(/\.git$/, "")}`.toLowerCase();
  }
  return `${host}/${path.split("/")[0]}`;
}

/** Dependency names written in a formula: depends_on and uses_from_macos, either quote style, optional parentheses. */
export function formulaDeps(text: string): string[] {
  const out = new Set<string>();
  for (const l of text.split("\n")) {
    const m = l.match(/^\s*(depends_on|uses_from_macos)[\s(]+["']([^"']+)["']/);
    if (m) out.add(m[2]!);
  }
  return [...out].sort();
}

/**
 * prebuilt, source or unknown for a formula url. First, a url that has a backslash, whitespace, a control character or an escaped dot (%2e) anywhere,
 * query and fragment included, is unknown: the URL parser may read its path differently from a download (it can turn a backslash into "/", it strips or
 * escapes whitespace and control characters, and it resolves %2e%2e as ".."; curl sends a backslash and %2e as written and refuses whitespace and control
 * characters). Otherwise the kind is read from the url's path as the parser gives it, with plain "." and ".." segments resolved as
 * curl resolves them; its host, query and fragment are not read (a text that is not a url is read without its query and fragment). The name of a release
 * asset is read with its percent-escapes decoded.
 * A release asset (/releases/download/) is source when its name says src or source, prebuilt when it carries a whole-word platform
 * or arch marker or is a dmg or pkg, and unknown when it says neither or both: it may be either, so a reader gives it the prebuilt-only checks and the
 * source review both, and never the upstream-tap approval. Any other url is source when it is an archive (.tar.*, .tgz, .tbz, .txz, .git, or under
 * /archive/), prebuilt when its extension says so (.zip, .dmg, .pkg, a bottle), and otherwise unknown, like an empty url: a missing or unrecognised kind is held.
 */
export function artifactKind(url: string): "prebuilt" | "source" | "unknown" {
  // The path alone: a query that says /releases/download/ is not a release, and neither is a host named releases (https://releases/download/x.zip) or archive.
  if (/[\\\s\x00-\x1f\x7f]|%2e/i.test(url)) return "unknown";
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split(/[?#]/)[0] ?? "";
  }
  if (path.includes("/releases/download/")) {
    let asset = path.split("/").pop() ?? "";
    try {
      asset = decodeURIComponent(asset);
    } catch {}
    asset = asset.toLowerCase();
    const src = /(^|[^a-z0-9])(src|sources?)([^a-z0-9]|$)/.test(asset);
    const platform = /(^|[^a-z0-9])(darwin|macos|mac|osx|arm64|aarch64|x86[_-]?64|x64|amd64|intel)([^a-z0-9]|$)/.test(asset) || /\.(dmg|pkg)$/.test(asset);
    // Both markers (tool-src-darwin-arm64.tar.gz): it names its source and a platform, so it cannot be told, and is not sent to the upstream-tap approval.
    if (src && platform) return "unknown";
    if (src) return "source";
    if (platform) return "prebuilt";
    return "unknown";
  }
  // The path alone counts, case folded, outside a release too.
  const u = path.toLowerCase();
  // The urls that were source before the kind could be unknown stay first, so a bottle that is a .tar.gz is still source; then every prebuilt shape, which
  // must come before the wider archive list (a .tar.zip, .tar.dmg, .tar.pkg or a bottle in .tar, .tar.bz2, .tbz, .txz or .tar.zst is prebuilt, not source).
  if (/(\.tar\.gz|\.tar\.xz|\.tgz|\.git)$/.test(u) || u.includes("/archive/")) return "source";
  if (/(\.zip|\.dmg|\.pkg)$/.test(u) || u.includes(".bottle")) return "prebuilt";
  if (/(\.tar(\.(gz|xz|bz2|zst|lz|lzma))?|\.tbz2?|\.txz)$/.test(u)) return "source";
  // An empty url (brew info gave none), or one that is no archive and no prebuilt shape (a raw file, an unmarked download, a bare .gz, .7z or .jar, a
  // /tarball/, /zipball/, codeload or sourceforge /download path): not read as source, which would give a listed upstream tap the surface review on a guess
  // (a new source archive still meets the kind check against the installed url). It is held for a manual review, on purpose and conservatively.
  return "unknown";
}

/** A formula or cask file at its directory, cased as brew writes it: the other formulae of a tap, never its tooling. */
export const isFormulaFile = (f: string) => /^(Formula|HomebrewFormula|Casks)\/.*\.rb$/.test(f);
/** Docs, readmes, licenses and .github/: what a formula reads only when it names them. */
const isDoc = (f: string) => f.startsWith(".github/") || f.endsWith(".md") || (/(^|\/)(LICENSE|README)[^/]*$/.test(f) && !/\.rb$/i.test(f));

/**
 * Whether brew may load, run, or resolve a name with a tap path (case ignored, as APFS does):
 * - any `.rb` file at any depth (Ruby that brew or a formula can require);
 * - `cmd`, `lib`, `Library`, `Aliases`, `.brew`, `audit_exceptions`, `style_exceptions`, and anything under them; the bare
 *   name too, which is how git lists a symlink or a submodule (gitlink) there;
 * - a top-level `*.json` file (formula_renames, cask_renames, tap_migrations, synced_versions_formulae, the audit and style
 *   exception lists, and any later one: brew reads the tap root's json files).
 */
export function brewLoads(f: string): boolean {
  return /\.rb$/i.test(f) || /^(cmd|lib|Library|Aliases|\.brew|audit_exceptions|style_exceptions)(\/|$)/i.test(f) || /^[^/]+\.json$/i.test(f);
}

/**
 * Whether a path is reached from the roots (case ignored): it is one, is under one, or holds one (a submodule or a link at
 * vendor reaches the root vendor/bin). The root "" is the whole tap.
 */
export function underRoot(f: string, roots: string[]): boolean {
  const l = f.toLowerCase();
  return roots.some((root) => {
    const r = root.toLowerCase();
    return r === "" || l === r || l.startsWith(`${r}/`) || r.startsWith(`${l}/`);
  });
}

/**
 * A symlink's target as a tap path ("" is the tap root), or undefined when it is absolute or leaves the tap. A ".." after a
 * path that is itself a symlink (isLink) goes up from that link's target, which text alone cannot tell: the whole tap ("").
 */
export function linkTarget(link: string, target: string, isLink: (p: string) => boolean = () => false): string | undefined {
  if (target.startsWith("/")) return undefined;
  const parts = link.split("/").slice(0, -1);
  for (const p of target.split("/")) {
    if (p === "" || p === ".") continue;
    if (p !== "..") parts.push(p);
    else if (parts.length && isLink(parts.join("/"))) return "";
    else if (!parts.pop()) return undefined;
  }
  return parts.join("/");
}

/**
 * Changed tap files that hold a formula update, besides the formula and cask files.
 * A prebuilt formula: only the files brew may load, run, or use to resolve a name (brewLoads), and anything `linked`
 * reaches, the tap paths a symlink at such a path points to (cmd/brew-x -> ../scripts/x.sh, or cmd -> tools).
 * Anything else (build tooling, scripts, tests, a Makefile, .gitignore, docs) is never loaded by brew, so it does not hold a
 * prebuilt update on its own. A source-built formula may build this very repository (a tap that is the project's own source
 * repo and not listed as an upstream tap), so for it every file but docs, licenses and .github/ still holds the update.
 * A formula that reads other files, or names one, still makes the changed tap files part of it (otherTapFiles).
 */
export function supportFilesChanged(changed: string[], sourceBuilt = false, linked: string[] = []): string[] {
  return changed.filter((f) => f !== "" && !isFormulaFile(f) && (sourceBuilt ? !isDoc(f) : brewLoads(f) || underRoot(f, linked)));
}

/**
 * The changed tap files a formula that loads other files can reach, besides its own file. Other formula and cask files count
 * only when a require or load line names them or the formula finds files by its own location (dynamicPath: a Dir glob or
 * a read at __dir__ can reach every one); otherwise a tap that bumps many formulae would hold each one on the others. A doc
 * (a readme, license, *.md, .github/) counts only when its file name is in the formula's text, or when the formula finds files by its own
 * location and lists files (a glob, Dir[...], children), which reaches a doc without its name.
 */
/** A formula's code that lists files (a glob, Dir[...], children, entries, find): at its own location it reaches a doc without naming it. */
const LISTS_FILES = /(?<![\w$@])Dir\b|\.(?:glob|children|each_child|entries|find|each_entry)\b/;
export function otherTapFiles(changed: string[], rbPath: string, text: string, code?: string): string[] {
  const near = dynamicPath(text, code);
  return changed.filter((f) => {
    if (f === "" || f === rbPath) return false;
    if (isDoc(f)) return text.includes(f.split("/").at(-1)!) || (near && LISTS_FILES.test(code ?? text));
    return !isFormulaFile(f) || near || namesFile(text, f);
  });
}

/** The changed tap files a formula's text names as paths (namesFile), docs left out: doc.install "README.md" is the archive's. */
export function namedTapFiles(others: string[], text: string): string[] {
  return others.filter((f) => !isDoc(f) && namesFile(text, f));
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Keg directories a formula writes into (bin/"x", etc/"x"): a tap path by that name counts only after __dir__ or a path. */
const KEG = /^(bin|sbin|etc|libexec|share|prefix|lib|include|man|pkgshare|var|opt|doc|frameworks)$/i;

/**
 * Whether a formula's text names a tap file as a path, case kept: a quoted or /-led directory of it ("scripts/" for
 * scripts/post.sh, "helpers/" for Formula/helpers/post.sh), or its file name quoted when it has an extension ("post.sh").
 * A bare word never counts (version, test do, def install). A directory named like a keg directory (bin/"foo", etc/"x")
 * counts only after __dir__ or a path ("#{__dir__}/bin/", path/"../bin/"), and its file name alone never does.
 * For another formula or cask, only a require or load line that names it (its name without .rb) counts.
 */
export function namesFile(text: string, f: string): boolean {
  const parts = f.split("/");
  const base = parts.at(-1)!;
  if (isFormulaFile(f)) {
    const stem = esc(base.slice(0, -3));
    return new RegExp(`(require_relative|require|load)\\b[^\\n]*(^|[^\\w-])${stem}($|[^\\w-])`, "m").test(text);
  }
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = esc(parts.slice(i, -1).join("/"));
    const keg = KEG.test(parts[i]!);
    if (new RegExp(keg ? `(__dir__\\}?|path\\s*\\/\\s*["'])\\/?(\\.\\.\\/)*${dir}\\/` : `["'/]${dir}\\/`).test(text)) return true;
  }
  if (parts.length > 1 && KEG.test(parts[0]!)) return false;
  return base.includes(".") && new RegExp(`["'/]${esc(base)}["']`).test(text);
}

/**
 * A Ruby program for brew's own Ruby (`brew ruby -e`, the formula text on stdin) that prints the text with string contents,
 * character literals, comments, heredoc bodies, =begin/=end blocks, the data after __END__ and local variable names (a block's
 * |path|, its reads, an assignment) blanked, byte for byte (newlines kept), lexed by Ripper, so only code is left. It exits non-zero when Ripper cannot
 * parse the text (2), the text is not UTF-8 (3), or a token is not where Ripper says it is (4).
 */
export const RUBY_CODE_ONLY = `require "ripper"
src = STDIN.binmode.read.force_encoding(Encoding::UTF_8)
exit 3 unless src.valid_encoding?
tree = Ripper.sexp(src)
exit 2 unless tree
starts = [0]
src.each_byte.with_index { |b, i| starts << i + 1 if b == 10 }
out = src.b
blank = lambda { |from, size| (from...from + size).each { |i| out.setbyte(i, 32) unless out.getbyte(i) == 10 } }
spot = lambda { |pos, tok| s = starts[pos[0] - 1] + pos[1]; exit 4 unless src.byteslice(s, tok.bytesize) == tok; s }
Ripper.lex(src).each do |pos, ev, tok|
  case ev
  when :on_tstring_content, :on_comment, :on_embdoc, :on_embdoc_beg, :on_embdoc_end, :on_CHAR then blank.(spot.(pos, tok), tok.bytesize)
  when :on___end__ then s = spot.(pos, tok); blank.(s, src.bytesize - s)
  end
end
names = lambda do |n|
  next unless n.is_a?(Array)
  if n[0] == :@ident then blank.(spot.(n[2], n[1]), n[1].bytesize)
  elsif !n[0].is_a?(Symbol) then n.each { |k| names.(k) }
  elsif %i[rest_param blockarg kwrest_param mlhs mlhs_paren mlhs_add_star mlhs_add_post].include?(n[0]) then n[1..-1].each { |k| names.(k) }
  end
end
walk = lambda do |n|
  next unless n.is_a?(Array)
  if (n[0] == :var_ref || n[0] == :var_field) && n[1].is_a?(Array) && n[1][0] == :@ident then names.(n[1]) end
  if n[0] == :params
    [1, 3, 4, 6, 7].each { |i| names.(n[i]) }
    (n[2] || []).each { |pair| names.(pair[0]) }
  end
  names.(n[2]) if n[0] == :block_var
  n.each { |k| walk.(k) }
end
walk.(tree)
STDOUT.binmode.write(out)
`;

/** Runs a Ruby program with the given stdin. why: what kept it from running, when it did not. */
export type RubyRun = (program: string, stdin: string) => Promise<{ rc: number; out: string; timedOut?: boolean; why?: string }>;

/** Settings that would change what the Ruby loads before the program runs. */
const RUBY_ENV = /^(RUBYOPT|RUBYLIB|GEM_HOME|GEM_PATH|BUNDLE_.*)$/;

/**
 * brew's own portable Ruby, run directly: <brew --repository>/Library/Homebrew/vendor/portable-ruby/current/bin/ruby, with
 * --disable-gems and RUBYOPT, RUBYLIB, GEM_HOME, GEM_PATH and BUNDLE_* unset. Never `brew ruby`: it is a developer command,
 * and its first use turns brew's developer mode on for good (brew update then follows master).
 */
export function portableRuby(
  exec: (argv: string[], o: { stdin?: string; timeoutMs?: number; soft?: boolean }) => Promise<{ rc: number; out: string; timedOut?: boolean }>,
  brew: string,
  canRun: (path: string) => Promise<boolean>,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 60_000,
): RubyRun {
  return async (program, stdin) => {
    const repo = await exec([brew, "--repository"], { timeoutMs, soft: true });
    const root = repo.out.trim();
    if (repo.rc !== 0 || repo.timedOut || !root.startsWith("/")) return { rc: 127, out: "", why: `brew --repository failed (rc ${repo.rc})` };
    const bin = `${root}/Library/Homebrew/vendor/portable-ruby/current/bin/ruby`;
    if (!(await canRun(bin))) return { rc: 127, out: "", why: `no runnable Ruby at ${bin}` };
    const unset = Object.keys(env).filter((k) => RUBY_ENV.test(k)).flatMap((k) => ["-u", k]);
    return exec(["/usr/bin/env", ...unset, bin, "--disable-gems", "-e", program], { stdin, timeoutMs, soft: true });
  };
}

/** What RUBY_CODE_ONLY's exit codes mean. */
const RUBY_RC: Record<number, string> = { 2: "Ripper cannot parse the formula", 3: "the formula is not UTF-8", 4: "a token is not where Ripper says", 125: "its answer is over the output bound" };

/**
 * A formula's code (RUBY_CODE_ONLY), or why it cannot be read that way: no Ruby, a non-zero exit, a timeout, a throw, or an
 * answer whose length is not the text's. The caller then reads the raw text (fails closed) and logs why.
 */
export async function rubyCode(text: string, ruby: RubyRun | undefined): Promise<{ code: string } | { why: string }> {
  if (!ruby) return { why: "no Ruby" };
  try {
    const r = await ruby(RUBY_CODE_ONLY, text);
    if (r.why) return { why: r.why };
    if (r.timedOut) return { why: "Ruby timed out" };
    if (r.rc !== 0) return { why: `Ruby exit ${r.rc}${RUBY_RC[r.rc] ? `: ${RUBY_RC[r.rc]}` : ""}` };
    if (Buffer.byteLength(r.out) !== Buffer.byteLength(text)) return { why: "Ruby's answer is not the formula's length" };
    return { code: r.out };
  } catch (e) {
    return { why: `Ruby could not run: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * A call of the formula's own path or tap method in its code (a local variable of that name is blanked by rubyCode), bare, on
 * self or as its @path/@tap field, whatever follows it; a .path call on a receiver that is not a local variable (another
 * formula's file: Formula["a/b/c"].path, Formulary.factory(n).path); or a .tap call without a block or with a block other than
 * &:symbol (a variable holding the tap; Object#tap takes a block).
 */
const PATH_OR_TAP =
  /(?<![\w$:.])(path|tap)\b(?![?!:])|self\s*&?\.\s*(path|tap)\b|[\w\])](\n\s*)?&?\.\s*path\b(?![?!:])|\.\s*tap\b(?!\s*(do\b|\{|\(?\s*&:\w))/;

/**
 * Whether a formula finds files by its own location: __dir__, __FILE__, a path or tap call (in its code), Tap:: or Tap. (not
 * CoreTap), TAP_DIRECTORY, HOMEBREW_LIBRARY, HOMEBREW_REPOSITORY, or a Taps path. Always on the raw text: send, __send__,
 * public_send or method( of path or tap, and instance_variable_get of @path or @tap.
 */
export function dynamicPath(text: string, code: string = text): boolean {
  return (
    /__dir__|HOMEBREW_(LIBRARY|REPOSITORY)|TAP_DIRECTORY/.test(text) ||
    /(^|[/"'])Taps($|[/"'])/m.test(text) ||
    /(__send__|public_send|send|method)\s*(\(\s*:?["']?|:["']?|["'])(path|tap)\b(?![?!])|instance_variable_get\s*(?:\(\s*)?:?["']?@(path|tap)\b/.test(text) ||
    /__FILE__|(?<!\w)Tap(\.|::)/.test(code) ||
    PATH_OR_TAP.test(code)
  );
}

const SEND_WORD = /(?<![\w$@])(?:__send__|public_send|send|method|public_method|instance_method|public_instance_method)\b(?![?!])/g;
// What follows the word: a paren, spaces, or a quote or colon right against it (`send"lo"+"ad", f`, `Kernel.send:"lo#{}ad", f`).
const ARG_START = /\(\s*|\s+|(?=["':])/y;
// One symbol or string in the code (its contents are blanked), with no escape or interpolation marker.
const LITERAL = /:\w+[?!=]?|:"[^"\\#]*"|"[^"\\#]*"|'[^'\\]*'/y;
/**
 * Whether a send, __send__, public_send or method( (and public_method, instance_method) in the code takes a name that is not one lone literal: its first
 * argument is an expression, so it can build "load". A lone literal is one symbol or string whose original text has no backslash (`"lo\x61d"` is load),
 * followed by a comma, a closing paren or brace, a semicolon, or the end of the line when the next line does not continue the expression with a leading dot
 * (`send("daol"\n  .reverse, f)`). The code and the text must line up (the lexer keeps the length); when they do not, every send counts.
 */
export function computedName(code: string, text: string = code): boolean {
  const aligned = text.length === code.length;
  for (const m of code.matchAll(SEND_WORD)) {
    ARG_START.lastIndex = m.index + m[0].length;
    if (!ARG_START.test(code)) continue;
    const a = ARG_START.lastIndex;
    if (a >= code.length) continue;
    LITERAL.lastIndex = a;
    if (!LITERAL.test(code)) return true;
    const b = LITERAL.lastIndex;
    if (!aligned || text.slice(a, b).includes("\\")) return true;
    let k = b;
    while (code[k] === " " || code[k] === "\t") k++;
    const c = code[k];
    if (c === undefined) continue;
    if (c === "," || c === ")" || c === "}" || c === ";") continue;
    if (c !== "\n" && c !== "\r") return true;
    while (k < code.length && /\s/.test(code[k]!)) k++;
    if (code[k] === "." || (code[k] === "&" && code[k + 1] === ".")) return true;
  }
  return false;
}
/** The text with the spellings of a word that hide it from a regex undone: line continuations and empty quote pairs (br""ew, --r""epo). */
const unhide = (t: string): string => t.replace(/\\\r?\n/g, "").replace(/(["'])\1/g, "");

/**
 * A formula that reads other files makes the changed tap files part of it. Read on its code (rubyCode; the raw text when that
 * fails, which fails closed), never inside a string or a comment: loading Ruby (require, load, autoload, eval, *_eval), reading
 * a file (IO/File reads, Pathname), and finding files by its own location (dynamicPath). File.dirname and File.expand_path
 * count only through what they are given (__dir__, __FILE__, a path or tap call). Always on the raw text: send, __send__,
 * public_send or method( of a load (by symbol, quoted symbol or string), a send of a name that is no literal, `:load.to_proc`, and
 * `brew --repo` in a subprocess string. Dir[...] and Dir.glob are not counted: in a formula
 * they list the build or staging directory (bin.install Dir["*"]); one aimed at the tap needs one of the forms above.
 */
export function loadsOtherFiles(text: string, code: string = text): boolean {
  return (
    /(?<![\w$@])(require_relative|require|autoload|load)(?=[\s("'%),;]|$)|(?<![\w$@])eval(?=[\s("')]|$)|(instance|class|module)_eval|(IO|File)\.(read|binread|open|readlines|foreach)|Pathname/m.test(
      code,
    ) ||
    dynamicPath(text, code) ||
    /(__send__|public_send|send|method)\s*(?:\(\s*)?:?["']?(require_relative|require|autoload|load|eval|instance_eval|class_eval|module_eval)\b/.test(text) ||
    // A method name that is no lone literal (send(m, f), send("lo" + "ad", f), Kernel.method(m)): any send or method( whose first argument is not one symbol or string
    // followed by a comma or a closing paren (a local variable's name is blanked in the code, so the argument shows as a comma).
    computedName(code, text) ||
    // :load.to_proc, :"load".to_proc, "load".to_sym.to_proc, [:load].map(&:to_proc) and any quoted or bracketed literal before .to_proc ("lo\x61d".to_sym.to_proc):
    // Kernel.load is public, so the proc of a load symbol loads a file.
    /(?:require_relative|require|autoload|load|eval|instance_eval|class_eval|module_eval)["']?\s*(?:\]\s*)?(?:\.\s*to_sym\s*)?\.\s*to_proc\b|["'\]]\s*(?:\.\s*to_sym\s*)?\.\s*to_proc\b|&:to_proc\b/.test(text) ||
    // A subprocess string that asks brew for the repository reaches the tap through the shell: `ruby $(brew --repo me/t)/lib/x.rb`, also quoted (br""ew --r""epo), continued
    // over a line, in any case, or split: "brew", then within 200 characters "--re" and "po".
    /\bbrew\b[^\n]{0,200}--re[^\n]{0,6}po/i.test(unhide(text))
  );
}
