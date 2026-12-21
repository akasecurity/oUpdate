// The formula's own Ruby parse (OUP-574): holds a formula whose AST loads or runs a file it does not name as a plain string.
// PARSE ONLY: the Ruby program below reads the formula text from stdin and walks the tree Ripper returns; it never evaluates,
// loads, requires, sends to or runs anything taken from that text. It only ADDS holds to the regex reader in formula-gates.ts.
import { loadsOtherFiles, type RubyRun } from "./formula-gates.ts";

/** What the AST walk found: why the formula holds, one entry per finding. A literal load of a path inside the tap is the regex reader's to hold. */
export interface AstFindings {
  holds: string[];
}

/**
 * The Ruby program for brew's portable Ruby (formula text on stdin). Output, one line each: `HOLD <rule> L<line>`,
 * then a last line `DONE`. Exits 2 when Ripper cannot parse the text, 125 when a bound is hit.
 * The walk uses an explicit stack (no recursion, so deep nesting is no stack overflow) and visits each node once.
 */
export const RUBY_AST_HOLD = String.raw`require "ripper"
src = STDIN.binmode.read.force_encoding(Encoding::UTF_8)
tree = Ripper.sexp(src)
exit 2 unless tree
LOADERS = %w[load require require_relative autoload].freeze
EVALS = %w[eval instance_eval class_eval module_eval instance_exec class_exec module_exec trace_var set_trace_func].freeze
SENDS = %w[send __send__ public_send method public_method instance_method public_instance_method singleton_method define_method define_singleton_method const_get instance_variable_get].freeze
FOLDS = %w[inject reduce to_enum enum_for].freeze
SYSTEMS = %w[system exec spawn popen].freeze
STDLIB = %w[json set fileutils time date uri digest securerandom erb yaml tempfile tmpdir optparse shellwords English benchmark pp].freeze
FORBID = (LOADERS + EVALS + SENDS + FOLDS + SYSTEMS + %w[alias_method to_proc refine using source_location caller_locations]).freeze
DISPLAY = %w[puts ohai opoo oh1 odie ofail onoe print p pp].freeze
GVARS = ["$LOAD_PATH", "$:", "$LOADED_FEATURES", "$\"", "$-I", "$!", "$@", "$0", "$PROGRAM_NAME"].freeze
CONSTS = %w[RbConfig ObjectSpace TracePoint Fiddle Ractor RubyVM HOMEBREW_PREFIX HOMEBREW_REPOSITORY HOMEBREW_LIBRARY].freeze
RUBYWORD = /\b(ruby|irb)\b/
KEGS = %w[bin sbin libexec prefix etc share pkgshare lib include opt_bin opt_prefix opt_libexec var buildpath testpath].freeze
ENVDANGER = /\A(RUBY|ENV\z|SHELLOPTS|LD_|DYLD_)/
READ_RECV = %w[File IO Kernel URI].freeze
RECV_NAMES = (READ_RECV + %w[Open3]).freeze
OWN_FILE = %w[path specified_path formula_files formula_dir const_source_location full_message].freeze
# Calls that hand back the class they are sent to (or a class reached through it): the result is a receiver the call sites do not see by name.
SELF_RET = %w[itself dup clone then yield_self tap freeze extend include prepend singleton_class ancestors superclass subclasses included_modules].freeze
# Words that take a command or a clause after them: a word after one of these is a first word.
XRESERVED = %w[if then do else elif while until time case for in select function coproc fi done esac env exec command builtin nohup xargs eval sudo nice sh bash zsh dash].freeze
SHELLMETA = /[;&|<>$\x60(){}\n*?~!]/
const_tok = lambda do |r|
  r = r[1] if r.is_a?(Array) && r[0] == :top_const_ref
  r = r[1] if r.is_a?(Array) && r[0] == :var_ref
  r.is_a?(Array) && r[0] == :@const ? r : nil
end
const_of = lambda { |r| (t = const_tok.(r)) ? t[1] : nil }
REPO = /(\bbrew\b|HOMEBREW_BREW_FILE).{0,200}--re.{0,6}po|HOMEBREW_(REPOSITORY|LIBRARY)/mi
CAP = 4096
out = []
note = lambda { |s| out << s; exit 125 if out.size > 500 }
hold = lambda { |rule, line| note.("HOLD #{rule} L#{line}") }
wrapped = {}
shown = {}
blocked = {}
memo = {}
content = lambda do |n|
  return nil unless n.is_a?(Array) && n[0] == :string_content
  n[1..-1].all? { |p| p.is_a?(Array) && p[0] == :@tstring_content && !p[1].include?("\\") } ? n[1..-1].map { |p| p[1] }.join : nil
end
plain_str = lambda do |n|
  n.is_a?(Array) && n[0] == :string_literal ? (n[1].nil? ? "" : content.(n[1])) : nil
end
plain_sym = lambda do |n|
  next nil unless n.is_a?(Array)
  if n[0] == :symbol_literal && n[1].is_a?(Array) && n[1][0] == :symbol && n[1][1].is_a?(Array) then n[1][1][1]
  elsif n[0] == :dyna_symbol then n[1].is_a?(Array) ? content.(n[1]) : nil
  end
end
plain_name = lambda { |n| plain_str.(n) || plain_sym.(n) }
name_of = lambda { |t| t.is_a?(Array) ? t[1] : nil }
line_of = lambda { |t| t.is_a?(Array) && t[2].is_a?(Array) ? t[2][0] : 0 }
arg_list = lambda do |a|
  a = a[1] if a.is_a?(Array) && a[0] == :arg_paren
  next [[], nil] unless a.is_a?(Array)
  if a[0] == :args_add_block
    list = a[1]
    items = []
    while list.is_a?(Array) && list[0] == :args_add_star
      post = list[3..-1] || []
      items = [[:splat]] + post + items
      list = list[1]
    end
    next [[[:splat]], a[2]] unless list.is_a?(Array) && (list.empty? || list[0].is_a?(Array))
    next [list + items, a[2]]
  end
  next [[[:splat]], nil] if a[0].is_a?(Symbol)
  [a, nil]
end
part = lambda do |p|
  next p[1] if p.is_a?(Array) && p[0] == :@tstring_content
  p.is_a?(Array) && p[0] == :string_embexpr && p.flatten.include?("HOMEBREW_BREW_FILE") ? "HOMEBREW_BREW_FILE" : "\0"
end
lit_text = lambda do |n|
  next nil unless n.is_a?(Array)
  next memo[n.object_id] if memo.key?(n.object_id)
  t = nil
  case n[0]
  when :xstring_literal
    t = n[1].is_a?(Array) ? n[1].map(&part).join : ""
  when :string_literal
    t = n[1].is_a?(Array) ? n[1][1..-1].map(&part).join : ""
  when :string_concat
    a = lit_text.(n[1]); b = lit_text.(n[2]); t = a && b && a.bytesize + b.bytesize <= CAP ? a + b : nil
  when :binary
    if n[2] == :+ then a = lit_text.(n[1]); b = lit_text.(n[3]); t = a && b && a.bytesize + b.bytesize <= CAP ? a + b : nil end
  end
  memo[n.object_id] = t
end
ESCAPES = { "n" => "\n", "t" => "\t", "s" => " ", "r" => "\r", "e" => "\e", "a" => "\a", "b" => "\b", "f" => "\f", "v" => "\v" }.freeze
# What follows \c, \C- and \M-: an escape of its own (decoded first, then the control or meta bit) or one character.
INNER = '(?:\\\\(?:[CM]-|c)){0,2}(?:\\\\(?:x\h{1,2}|u\h{4}|u\{[\h ]*\}|[0-7]{1,3}|[\s\S])|[\s\S])'
# What Ruby makes of a double-quoted (or backtick) string's escapes, in one left-to-right pass: an escaped backslash stays one backslash, and an escape that builds a backslash,
# a newline or a space is what the shell then reads.
ESC_RE = /\\(?:x(\h{1,2})|u(\h{4})|u\{([\h ]*)\}|([0-7]{1,3})|(\r?\n)|C-(#{INNER})|c(#{INNER})|M-(#{INNER})|([\s\S]))/
rb_esc = lambda do |t|
  t.gsub(ESC_RE) do
    m = $~
    if m[1] then (m[1].hex.chr(Encoding::UTF_8) rescue "?")
    elsif m[2] then (m[2].hex.chr(Encoding::UTF_8) rescue "?")
    elsif m[3] then m[3].split.map { |h| (h.hex.chr(Encoding::UTF_8) rescue "?") }.join
    elsif m[4] then ((m[4].oct & 255).chr(Encoding::UTF_8) rescue "?")
    elsif m[5] then ""
    elsif m[6] || m[7] then ((rb_esc.(m[6] || m[7]).ord & 0x9f).chr rescue "?")
    elsif m[8] then rb_esc.(m[8])
    else ESCAPES.fetch(m[9], m[9])
    end
  end
end
# What a shell reads of a string's value: a line continuation (a backslash that is not itself escaped, then a newline), then quotes, backslashes,
# empty substitutions and braces of a plain name are gone.
shell_drop = lambda { |v| v.gsub(/\$\{\w*\}/, "").gsub("$()", "").delete("\"'\\\\\x60") }
shell_read = lambda { |v| shell_drop.(v.gsub(/\\(\r?\n|[\s\S])/) { $1.end_with?("\n") ? "" : $& }) }
# The text as written, with its \xHH, \NNN and \uHHHH read and its backslashes then dropped, and no line continuation after the read: a newline such an escape makes is the decoder's own. A string the shell hands on to a decoder of its own (printf, echo, $'...') is read
# after the quotes with the backslash in front of its escape still there, so this reading holds r\\x75by whatever quote the formula put it in; the parse does not keep which.
late_esc = lambda do |t|
  t.gsub(/\\\r?\n/, "").gsub(/\\x(\h{1,2})/) { $1.hex.chr(Encoding::UTF_8) }.gsub(/\\u\{(\h+)\}|\\u(\h{4})/) { ($1 || $2).hex.chr(Encoding::UTF_8) }.gsub(/\\([0-7]{1,3})/) { $1.oct.chr(Encoding::UTF_8) }
end
shell_ruby = lambda { |t| RUBYWORD.match?(shell_read.(rb_esc.(t))) || RUBYWORD.match?((shell_drop.(late_esc.(t)) rescue "")) }
repo_text = lambda do |t|
  t = t.gsub(/\\x(\h{1,2})/) { $1.hex.chr }.gsub(/\\u\{(\h+)\}|\\u(\h{4})/) { ($1 || $2).hex.chr(Encoding::UTF_8) }.gsub(/\\([0-7]{1,3})/) { $1.oct.chr }
  t = t.delete("\"'\\\\\x60").gsub("$()", "").gsub(/\s+/, " ")
  t.include?("--re") ? REPO.match?(t) : t.include?("HOMEBREW_")  && REPO.match?(t)
end
check_arg_symbols = lambda do |list, blk, line|
  list.each do |a|
    next unless a.is_a?(Array)
    if a[0] == :symbol_literal || a[0] == :dyna_symbol
      v = plain_sym.(a)
      hold.("computed-symbol", line) if v.nil? || FORBID.include?(v)
    end
  end
  if blk.is_a?(Array) && (blk[0] == :symbol_literal || blk[0] == :dyna_symbol)
    v = plain_sym.(blk)
    hold.("block-symbol", line) if v.nil? || FORBID.include?(v)
  elsif blk.is_a?(Array)
    hold.("block-argument", line)
  end
end
keg_ok = lambda do |n|
  next false unless n.is_a?(Array)
  # Only a bare method call is the keg: a local variable that carries the same name is whatever the formula assigned to it.
  ident = lambda { |i| i.is_a?(Array) && i[0] == :vcall && i[1].is_a?(Array) && i[1][0] == :@ident && KEGS.include?(i[1][1]) }
  if n[0] == :binary && n[2] == :/
    # Pathname#/ with an absolute right side is that side alone.
    ident.(n[1]) && (t = plain_str.(n[3])) && !t.include?("..") && !t.start_with?("/")
  elsif n[0] == :string_literal && n[1].is_a?(Array) && n[1][0] == :string_content
    n[1][1..-1].all? { |p| p.is_a?(Array) && (p[0] == :@tstring_content && !p[1].include?("..") && !p[1].include?("\\") || p[0] == :string_embexpr && p[1].is_a?(Array) && p[1].size == 1 && ident.(p[1][0])) }
  else
    false
  end
end
hash_ok = lambda do |h|
  pairs = h[1].is_a?(Array) && h[1][0] == :assoclist_from_args ? h[1][1] : nil
  pairs.is_a?(Array) && pairs.all? { |a| a.is_a?(Array) && a[0] == :assoc_new && (k = plain_str.(a[1])) && !ENVDANGER.match?(k) }
end
site = lambda do |name, recv, args, is_blocked, line|
  list, blk = arg_list.(args)
  check_arg_symbols.(list, blk, line)
  rc = const_of.(recv)
  # A word shown to a person or handed to a program as an argument dispatches nothing.
  list.each { |a| shown[a.object_id] = true if a.is_a?(Array) } if DISPLAY.include?(name) || SYSTEMS.include?(name) || rc == "Open3"
  if %w[source_location caller_locations caller __dir__ refine using].include?(name) then hold.("own-location", line)
  elsif name == "open" && (recv.nil? || rc == "Kernel") then hold.("file-read", line)
  elsif rc && READ_RECV.include?(rc) && %w[new open read binread readlines foreach for_fd sysopen sysread pread copy_stream].include?(name) then hold.("file-read", line)
  elsif rc && READ_RECV.include?(rc) && %w[method public_method singleton_method].include?(name) && !list.empty? then hold.("file-method", line)
  elsif %w[backtrace backtrace_locations].include?(name) then hold.("own-location", line)
  elsif OWN_FILE.include?(name) then hold.("own-file", line)
  elsif SYSTEMS.include?(name) || rc == "Open3"
    argv = list.dup
    if argv[0].is_a?(Array) && argv[0][0] == :hash
      hold.("env-hash", line) unless hash_ok.(argv[0])
      argv = argv[1..-1]
    end
    argv.each do |a|
      es = a.is_a?(Array) && a[0] == :array && a[1].is_a?(Array) ? a[1] : [a]
      es.each do |e|
        v = lit_text.(e)
        next unless v
        if RUBYWORD.match?(v) then hold.("ruby-argv", line)
        elsif shell_ruby.(v) then hold.("shell-quote", line)
        end
      end
    end
    first = argv[0]
    first = first[1][0] if first.is_a?(Array) && first[0] == :array && first[1].is_a?(Array) && first[1].size > 0
    unless argv.empty?
      hold.("system-computed", line) unless plain_str.(first) || keg_ok.(first)
      hold.("shell-string", line) if argv.size == 1 && (v = plain_str.(first)) && SHELLMETA.match?(v)
      # A keg path with text after it is one shell string too: the interpolation is no metacharacter, the text around it is.
      hold.("keg-shell", line) if argv.size == 1 && first.is_a?(Array) && first[0] == :string_literal && plain_str.(first).nil? && keg_ok.(first) && (v = lit_text.(first)) && SHELLMETA.match?(v)
    end
  elsif LOADERS.include?(name)
    p = name == "autoload" ? list[1] : list[0]
    s = plain_str.(p)
    if s.nil? || list.include?([:splat]) then hold.("loader-path-not-literal", line)
    elsif s.start_with?("/", "~") || s.include?("..") then hold.("loader-path-outside-tap", line)
    elsif name != "require" || !STDLIB.include?(s) then hold.("loader-literal", line)
    end
  elsif EVALS.include?(name)
    ok = name != "eval" && is_blocked && list.empty?
    hold.("eval", line) unless ok
  elsif SENDS.include?(name)
    f = list[0]
    if f
      v = plain_name.(f)
      hold.("computed-name", line) if v.nil? || FORBID.include?(v)
      hold.("receiver-local", line) if name == "const_get" && v && RECV_NAMES.include?(v)
    end
  elsif name == "alias_method"
    list.each { |a| v = plain_name.(a); hold.("computed-name", line) if v.nil? || FORBID.include?(v) }
  elsif FOLDS.include?(name)
    if name == "to_enum" || name == "enum_for"
      f = list[0]
      if f
        v = plain_name.(f)
        hold.("computed-name", line) if v.nil? || FORBID.include?(v)
      end
    elsif !is_blocked
      list.each { |a| hold.("fold-splat", line) if a == [:splat] }
      list.each { |a| hold.("computed-name", line) if a.is_a?(Array) && %i[var_ref vcall call method_add_arg fcall string_literal].include?(a[0]) && plain_name.(a).nil? }
    end
  elsif name == "to_proc"
    v = plain_sym.(recv)
    hold.("to_proc", line) if v.nil? || FORBID.include?(v)
  end
end
strs = []
scoped = {}
stack = [tree]
until stack.empty?
  n = stack.pop
  next unless n.is_a?(Array)
  if (n[0] == :call || n[0] == :command_call) && n[1].is_a?(Array)
    scoped[n[1].object_id] = true unless SELF_RET.include?(name_of.(n[3]))
  elsif n[0] == :const_path_ref && n[1].is_a?(Array)
    scoped[n[1].object_id] = true
  end
  case n[0]
  when :super
    list, blk = arg_list.(n[1])
    check_arg_symbols.(list, blk, 0)
  when :var_ref, :top_const_ref
    # The formula's own text after __END__ (patch :DATA names a symbol, which is no read).
    hold.("own-file", 0) if const_of.(n) == "DATA"
    # A file, process or URL class used as a value (kept in a variable, a list, a hash, handed on or returned by a call) is a receiver the call sites above do not see by name.
    # Only the receiver of a call and the scope of a :: name are the class itself.
    hold.("receiver-local", line_of.(const_tok.(n))) if (c = const_of.(n)) && RECV_NAMES.include?(c) && !scoped[n.object_id]
  when :alias
    n[1..2].each do |o|
      v = o.is_a?(Array) && o[0] == :symbol_literal && o[1].is_a?(Array) && o[1][0].is_a?(Symbol) && o[1][0] != :symbol ? o[1][1] : plain_sym.(o)
      hold.("alias", name_of.(o && o[1]) ? line_of.(o[1]) : 0) if v.nil? || FORBID.include?(v)
    end
  when :method_add_block
    blocked[n[1].object_id] = true if n[1].is_a?(Array)
  when :command
    site.(name_of.(n[1]), nil, n[2], blocked[n.object_id], line_of.(n[1]))
  when :command_call
    site.(name_of.(n[3]), n[1], n[4], blocked[n.object_id], line_of.(n[3]))
  when :method_add_arg
    c = n[1]
    if c.is_a?(Array) && c[0] == :fcall
      wrapped[c.object_id] = true
      site.(name_of.(c[1]), nil, n[2], blocked[n.object_id], line_of.(c[1]))
    elsif c.is_a?(Array) && c[0] == :call
      wrapped[c.object_id] = true
      site.(name_of.(c[3]), c[1], n[2], blocked[n.object_id], line_of.(c[3]))
    end
  when :fcall, :vcall
    site.(name_of.(n[1]), nil, nil, blocked[n.object_id], line_of.(n[1])) unless wrapped[n.object_id]
  when :call
    site.(name_of.(n[3]), n[1], nil, blocked[n.object_id], line_of.(n[3])) unless wrapped[n.object_id]
  when :string_literal, :xstring_literal, :string_concat, :binary
    strs << n
    if n[0] == :string_literal
      v = plain_str.(n)
      hold.("name-literal", 0) if v && FORBID.include?(v) && !shown[n.object_id]
      hold.("ruby-env", 0) if v && v.start_with?("RUBYOPT", "RUBYLIB", "BASH_ENV", "HOMEBREW_")
    end
  when :symbol_literal, :dyna_symbol
    v = plain_sym.(n)
    hold.("name-literal", 0) if v && FORBID.include?(v) && !shown[n.object_id]
  when :array
    hold.("name-literal", 0) if n[1].is_a?(Array) && n[1].any? { |e| e.is_a?(Array) && e[0] == :@tstring_content && FORBID.include?(e[1]) }
  when :@gvar
    hold.("load-path", line_of.(n)) if GVARS.include?(n[1])
  when :@const
    hold.("reflection", line_of.(n)) if CONSTS.include?(n[1])
  when :@kw
    hold.("own-location", line_of.(n)) if n[1] == "__FILE__"
  end
  n.each { |k| stack << k if k.is_a?(Array) }
end
strs.reverse_each do |n|
  t = lit_text.(n)
  hold.("brew-repository", 0) if t && t.bytesize > 4 && repo_text.(t)
  next unless n[0] == :xstring_literal
  if t && RUBYWORD.match?(t) then hold.("ruby-command", 0)
  elsif t && shell_ruby.(t) then hold.("shell-quote", 0)
  end
  # The first word of a command string is plain text or a keg path.
  if n[1].is_a?(Array)
    started = false
    first_keg = false
    head = ""
    n[1].each do |p|
      if p.is_a?(Array) && p[0] == :@tstring_content
        s = started ? p[1] : p[1].lstrip
        next if s.empty?
        started = true
        head += rb_esc.(s)
        # White space written as itself ends the first word; one after a backslash is escaped (to Ruby, or to the shell when the backslash is a doubled one).
        break if s.match?(/(?<!\\)\s/)
      else
        keg = p.is_a?(Array) && p[0] == :string_embexpr && p[1].is_a?(Array) && p[1].size == 1 && p[1][0].is_a?(Array) && p[1][0][0] == :vcall && p[1][0][1].is_a?(Array) && KEGS.include?(p[1][0][1][1])
        unless keg
          # White space the formula spelled with an escape (\x20, \t) is white space to the shell, but only one plain word then a space or tab then the interpolation is an argument.
          # Anything else the escapes can build (a quote, a comment, a newline, ;, a reserved word, a prefix command) hides where the first word is, so the word is held.
          w = head[/\A[A-Za-z0-9_.\/-]+(?=[ \t]\z)/]
          break if w && !XRESERVED.include?(w)
          hold.("xstring-word", 0)
          break
        end
        first_keg = true unless started
        started = true
        head += "\0"
      end
    end
    # A keg path with text after it is one shell string too: the text around the interpolation is the shell's, and only the first word was read.
    hold.("keg-shell", 0) if first_keg && t && [t, rb_esc.(t)].any? { |x| SHELLMETA.match?(x.rstrip) }
  end
end
puts out
puts "DONE"
`;

/** A formula over this holds without a parse: the walk is linear but its time at 10 MB is seconds (0.9 s at 1 MB, 11.8 s at 10 MB measured), and a real formula is a few KB. */
export const MAX_FORMULA_BYTES = 2_000_000;

/** What RUBY_AST_HOLD's exit codes mean. */
const AST_RC: Record<number, string> = { 2: "Ripper cannot parse the formula", 125: "its answer is over the bound" };

/**
 * The AST findings of a formula's text, or why Ruby could not read it: no Ruby (absent: the regex reader is all there is), a non-zero exit, a timeout, a throw, or an answer
 * that does not end with DONE. The caller holds the formula on any why, absent Ruby included (fails closed).
 */
export async function astHolds(text: string, ruby: RubyRun | undefined): Promise<AstFindings | { why: string; absent?: true }> {
  if (!ruby) return { why: "no Ruby", absent: true };
  if (Buffer.byteLength(text) > MAX_FORMULA_BYTES) return { why: "the formula is over the size bound" };
  try {
    const r = await ruby(RUBY_AST_HOLD, text);
    if (r.why) return r.rc === 127 ? { why: r.why, absent: true } : { why: r.why };
    if (r.timedOut) return { why: "Ruby timed out" };
    if (r.rc !== 0) return { why: `Ruby exit ${r.rc}${AST_RC[r.rc] ? `: ${AST_RC[r.rc]}` : ""}` };
    const lines = r.out.split("\n");
    if (lines.at(-2) !== "DONE" || lines.at(-1) !== "") return { why: "Ruby's answer did not end with DONE" };
    const found: AstFindings = { holds: [] };
    for (const l of lines.slice(0, -2)) {
      if (l.startsWith("HOLD ")) found.holds.push(l.slice(5));
      else return { why: "Ruby's answer has a line this reader does not know" };
    }
    return found;
  } catch (e) {
    return { why: `Ruby could not run: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Whether a formula that has other changed tap files holds. The regex reader (loadsOtherFiles) holds exactly what it held before; the parse only ADDS holds: a finding,
 * a parse that failed, timed out or answered badly, and no Ruby at all (all fail closed). legacy: the regex reader holds (the old message); parsed: the parse holds;
 * failed: Ruby could not read it.
 */
export function readDecision(text: string, code: string | undefined, ast: AstFindings | { why: string; absent?: true }): { kind: "legacy" } | { kind: "parsed"; why: string } | { kind: "failed"; why: string } | null {
  if (loadsOtherFiles(text, code)) return { kind: "legacy" };
  if ("holds" in ast) return ast.holds.length ? { kind: "parsed", why: [...new Set(ast.holds)].slice(0, 5).join("; ") } : null;
  return { kind: "failed", why: ast.why };
}
