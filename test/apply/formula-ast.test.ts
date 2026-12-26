import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FORMULA_BYTES, RUBY_AST_HOLD, astHolds, readDecision } from "../../src/apply/formula-ast.ts";
import { loadsOtherFiles, rubyCode } from "../../src/apply/formula-gates.ts";
import { cleanupFixtures, portableRubyPath, realRuby, rubyCpuMs } from "./tap-fixture.ts";
import { growthOn, growthOnAsync, HANG_GUARD_MS, linearLimit } from "../machine-speed.ts";

afterAll(cleanupFixtures);
const dir = mkdtempSync(join(tmpdir(), "oupdate-ast-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const held = async (text: string) => {
  const r = await astHolds(`class Tool < Formula\n${text}\nend\n`, realRuby);
  if ("why" in r) throw new Error(`unexpected why: ${r.why}`);
  return r.holds.length > 0;
};

// The oracle: real Ruby loads or evals the spelling, and a flag file says whether it did. One process per corpus; one fork per spelling.
const PROBE = String.raw`require "json"
require "pathname"
list = JSON.parse(STDIN.read)
Dir.chdir(ARGV[0])
# Stand-ins for what a formula has: its keg directory, its own file as the formula API gives it, and the text after __END__.
class Formula
  def self.[](_n); new; end
  def path; Pathname.new("x.rb"); end
  def specified_path; path; end
  def tap; self; end
  def formula_files; [path]; end
end
def bin; Pathname.new("lib"); end
# Homebrew's own system takes a Pathname as an argument.
module Brewish
  def system(*a); super(*a.map { |x| x.is_a?(Pathname) ? x.to_s : x }); end
end
Object.prepend(Brewish)
Object.const_set(:DATA, File.open("x.rb"))
list.each_with_index do |code, i|
  pid = fork do
    ENV["PROBE_I"] = i.to_s
    $stderr.reopen("/dev/null"); $stdout.reopen("/dev/null")
    b = TOPLEVEL_BINDING
    Object.const_set(:HOMEBREW_BREW_FILE, ARGV[0] + "/bin/brew")
    b.local_variable_set(:f, File.expand_path("x.rb")); b.local_variable_set(:m, ARGV[1]); b.local_variable_set(:meth, ARGV[1].to_sym)
    begin; b.eval(code, "probe", 1); rescue Exception; end
    exit!(0)
  end
  Process.wait(pid)
end
puts Dir.glob("flag_*").map { |n| n.sub("flag_", "").to_i }.sort.to_json
`;
const loadedBy = async (spellings: string[], word: string): Promise<Set<number>> => {
  const ruby = portableRubyPath() ?? Bun.which("ruby")!;
  const work = mkdtempSync(join(dir, "probe-"));
  mkdirSync(join(work, "lib"));
  const flag = `File.write("flag_#{ENV["PROBE_I"]}", "1")\n`;
  writeFileSync(join(work, "x.rb"), flag);
  writeFileSync(join(work, "lib", "x.rb"), flag);
  writeFileSync(join(work, "benchmark.rb"), flag);
  const sh = `#!/bin/sh\nprintf 1 > "flag_$PROBE_I"\n`;
  writeFileSync(join(work, "x.sh"), sh, { mode: 0o755 });
  writeFileSync(join(work, "lib", "x.sh"), sh, { mode: 0o755 });
  const bin = join(work, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "brew"), `#!/bin/sh\necho "${work}"\n`, { mode: 0o755 });
  Bun.spawnSync(["ln", "-s", ruby, join(bin, "ruby")]);
  const progs = spellings.map((s) => s.replaceAll("WORD", word).replaceAll("WORKDIR", work));
  const p = Bun.spawn([ruby, "--disable-gems", "-e", PROBE, work, word], {
    stdin: new TextEncoder().encode(JSON.stringify(progs)),
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: work },
  });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return new Set(JSON.parse(out.trim().split("\n").at(-1)!) as number[]);
};

// Spellings of one dispatch word: NAME builds "WORD" (load, require or eval) any way a formula could; CALL dispatches it.
const names = (w: string) => {
  const a = w.slice(0, 2), b = w.slice(2);
  const hex = `${w.slice(0, 2)}\\x${w.charCodeAt(2).toString(16)}${w.slice(3)}`;
  const oct = `${w.slice(0, 2)}\\${w.charCodeAt(2).toString(8).padStart(3, "0")}${w.slice(3)}`;
  return [
    `"${a}" + "${b}"`, `'${a}'+'${b}'`, `"${a}" "${b}"`, `"${[...w].reverse().join("")}".reverse`, `"#{"${a}"}${b}"`, `%w[${a} ${b}].join`, `"${hex}"`, `"${oct}"`,
    `["${a}","${b}"].join`, `"${w.toUpperCase()}".downcase`, `"${a}#{}${b}"`, `"${w}".to_sym`, `"${w}".intern`, `"${a}#{}${b}".to_sym`, `m_`, `WORD_VAR`,
  ];
};
const ARGS = (w: string) => (w === "eval" ? `"File.write(%(flag_#{ENV[%(PROBE_I)]}), %(1))"` : "f");
const calls = (w: string, n: string) => {
  const args = ARGS(w);
  return [
    `send(${n}, ${args})`, `__send__(${n}, ${args})`, `public_send(${n}, ${args})`, `Kernel.send(${n}, ${args})`, `Kernel.public_send(${n}, ${args})`, `Kernel.__send__(${n}, ${args})`,
    `send ${n}, ${args}`, `Kernel.send ${n}, ${args}`, `method(${n}).call(${args})`, `Kernel.method(${n}).call(${args})`, `Kernel.public_method(${n}).call(${args})`,
    `Kernel.instance_method(${n}).bind_call(Kernel, ${args})`, `send(send(:send, ${n}) , ${args})`, `Kernel.send(:send, ${n}, ${args})`, `public_send(:send, ${n}, ${args})`,
  ];
};
// A symbol built any way but spelled out, handed to a dispatcher as a block argument (&s): Symbol#to_proc calls Kernel.<name>(arg).
const builders = (w: string) => {
  const a = w.slice(0, 2), b = w.slice(2);
  return [
    `("${a}" + "${b}").to_sym`, `"${[...w].reverse().join("")}".reverse.to_sym`, `%w[${a} ${b}].join.to_sym`, `[${[...w].map((c) => c.charCodeAt(0)).join(",")}].pack("c*").to_sym`,
    `ENV.fetch("NOPE_X", "${a}#{}${b}").to_sym`, `<<~E.strip.to_sym\n      ${w}\n    E`, `Kernel.methods.grep(/^${w}$/).first`,
  ];
};
const dispatchers = (w: string, S: string) => [
  `[Kernel].each_with_object(${ARGS(w)}, &${S})`, `[${ARGS(w)}].inject(::Kernel, &${S})`, `proc(&${S}).call(Kernel, ${ARGS(w)})`, `lambda(&${S}).call(Kernel, ${ARGS(w)})`,
  `define_singleton_method(:zz, &${S}); zz(Kernel, ${ARGS(w)})`, `Enumerator.new { |y| y << Kernel }.each_with_object(${ARGS(w)}, &${S})`,
];
const blockArgs = (w: string) => builders(w).flatMap((bld) => [...dispatchers(w, "s").map((d) => `s = ${bld}; ${d}`), ...dispatchers(w, "(" + bld + ")")]);
const corpus = (w: string) => [
  ...blockArgs(w),
  ...names(w).flatMap((n) => calls(w, n === "m_" ? "m" : n === "WORD_VAR" ? "meth" : n)),
  `m = "${w}"; send(m, ${ARGS(w)})`, `send(:send, "${w.slice(0, 2)}" + "${w.slice(2)}", ${ARGS(w)})`, `send("${w}", ${ARGS(w)})`.replace(`"${w}"`, `"${w.slice(0, 2)}" + "${w.slice(2)}"`),
  `:${w}.to_proc.call(Kernel, ${ARGS(w)})`, `:"${w}".to_proc.call(Kernel, ${ARGS(w)})`, `"${w}".to_sym.to_proc.call(Kernel, ${ARGS(w)})`, `%i[${w}].map(&:to_proc)[0].call(Kernel, ${ARGS(w)})`,
  `%s(${w}).to_proc.call(Kernel, ${ARGS(w)})`, `[:${w}].inject(Kernel) { |k, s| k }; Kernel.method(:${w}).call(${ARGS(w)})`, `Kernel.method(:${w}).to_proc.call(${ARGS(w)})`,
  `[Kernel].each_with_object(1, &:${w})`, `[${ARGS(w)}].each(&method(:${w}))`, `[${ARGS(w)}].each(&Kernel.method(:${w}))`, `[${ARGS(w)}].each(&:"${w}".to_proc.curry[Kernel])`,
  `alias zzz ${w}; zzz ${ARGS(w)}`, `Kernel.singleton_class.send(:alias_method, :zzz, :${w}); Kernel.zzz(${ARGS(w)})`, `Kernel.singleton_class.alias_method(:zzz, :${w}); Kernel.zzz(${ARGS(w)})`,
  `[Kernel].each_entry { |k| k.send(:${w}, ${ARGS(w)}) }`, `Kernel.to_enum(:${w}, ${ARGS(w)}).first`, `Kernel.enum_for(:${w}, ${ARGS(w)}).first`, `Kernel.to_enum("${w.slice(0, 2)}#{}${w.slice(2)}", ${ARGS(w)}).first`,
  `[1].inject(Kernel) { |k, _| k.send(:${w}, ${ARGS(w)}) }`, `Object.const_get(:Kernel).send(:${w}, ${ARGS(w)})`, `Object.const_get("Ker" + "nel").send(:${w}, ${ARGS(w)})`,
  `Kernel.define_singleton_method(:zzz) { |x| Kernel.send(:${w}, x) }; Kernel.zzz(${ARGS(w)})`,
  `define_method(:zzz) { |x| Kernel.send(:${w}, x) }`,
  `Kernel.singleton_method("${w}").call(${ARGS(w)})`, `Kernel.singleton_method(:${w}).call(${ARGS(w)})`, `Kernel.singleton_method("${w}".to_sym).call(${ARGS(w)})`, `Kernel.singleton_method("${w}".intern).call(${ARGS(w)})`,
  `Kernel.singleton_method(:${w}.to_s).call(${ARGS(w)})`, `m = :${w}; Kernel.singleton_method(m).call(${ARGS(w)})`, `@m = :${w}; Kernel.singleton_method(@m).call(${ARGS(w)})`,
  `h = {a: :${w}}; Kernel.singleton_method(h[:a]).call(${ARGS(w)})`, `Kernel.singleton_method(true ? :${w} : :x).call(${ARGS(w)})`, `n = 1; Kernel.singleton_method(case n when 1 then :${w} else :x end).call(${ARGS(w)})`,
  `def zz(m: :${w}) = Kernel.singleton_method(m).call(${ARGS(w)}); zz`, `[${ARGS(w)}].each(&Kernel.singleton_method("${w}"))`, `${ARGS(w)}.then(&Kernel.singleton_method(:${w}))`,
  `Kernel.method(:${w}) === ${ARGS(w)}`, `Kernel.method(:${w}).curry(1)[${ARGS(w)}]`, `(Kernel.method(:${w}) << ->(x) { x }).call(${ARGS(w)})`, `Kernel.method(:${w}).unbind.bind_call(Kernel, ${ARGS(w)})`,
  `define_singleton_method(:zz, &Kernel.method(:${w})); zz(${ARGS(w)})`, `Object.const_set(:JSON, Kernel); JSON.${w}(${ARGS(w)})`, `Object.const_set(:YAML, Kernel); YAML.${w}(${ARGS(w)})`, `Object.const_set(:Psych, Kernel); Psych::${w} ${ARGS(w)}`, `Kernel::${w} ${ARGS(w)}`, `::Kernel.${w} ${ARGS(w)}`,
];
// Spellings that are not about one dispatch word: a changed load path, a Ruby run on a tap file, reads of the formula's own location.
const wordless = [
  `$LOAD_PATH.unshift(File.dirname(f)); require "benchmark"`, `$: << File.dirname(f); require "benchmark"`, `$LOADED_FEATURES.delete_if { |x| x.include?("benchmark") }; $LOAD_PATH.unshift(File.dirname(f)); require "benchmark"`,
  `$".clear; $:.unshift(File.dirname(f)); require "benchmark"`, `$LOAD_PATH.push(File.dirname(f)); require "x"`,
  `system("ruby", f)`, `system({"RUBYOPT" => "-r#{f}"}, "ruby", "-e", "1")`, `system RbConfig.ruby, f`, `Process.spawn("ruby", f); Process.wait`, `fork { exec "ruby", f }; Process.wait`,
  `require "open3"; Open3.capture2("ruby", f)`, `IO.popen(["ruby", f]).read`, `%x(ruby #{f})`, "\`ruby #{f}\`", `system "ruby #{f}"`, `exec "ruby", f`, `system "ruby", "-I", File.dirname(f), "-rx", "-e", "1"`,
  `system({"RUBYLIB" => File.dirname(f)}, "ruby", "-rx", "-e", "1")`,
  `RubyVM::InstructionSequence.compile_file(f).eval`,
  `system "env ruby #{f}"`, `system "sh -c 'ruby #{f}'"`, `system "cd / && ruby #{f}"`, `system(%w[ru by].join, f)`, `system("ybur".reverse, f)`, `g = "ruby"; system g, f`, `g = "ruby"; IO.popen([g, f]).read`,
  `g = "ruby"; fork { Process.exec(g, f) }; Process.wait`, `system({"RU" + "BYOPT" => "-r#{f}"}, "ruby", "-e", "1")`, `system({"BASH_ENV" => File.expand_path("x.sh")}, "bash", "-c", "true")`,
  `system ENV.fetch("NOPE_RUBY", "ruby"), f`,
];
const shell = [
  `system "sh $(brew --repo me/t)/x.sh"`, `system "sh $(brew --repo)/lib/x.sh"`, `system "sh", "-c", "sh $(brew --repo me/t)/x.sh"`, `system "sh $(br""ew --repo)/x.sh"`,
  `system "sh $(brew --re""po)/x.sh"`, `system "sh $(brew --rep""o)/x.sh"`, `system "sh $(brew --re" + "po)/x.sh"`, `system "sh $(brew\${IFS}--repo)/x.sh"`, `system "sh $(BREW --repo)/x.sh"`,
  `system "sh $(br\\"\\"ew --repo)/x.sh"`, `system "sh $(b'r'ew --repo)/x.sh"`, `system "sh $(\\x62rew --repo)/x.sh"`, `system "sh $(brew \\\n  --repo)/x.sh"`,
  `system <<~EOS\n      sh $(brew --repo)/x.sh\n    EOS`, `system <<~EOS\n      sh $(brew \\\n      --repo)/x.sh\n    EOS`, `\`sh $(brew --repo)/x.sh\``, `%x(sh $(brew --repo)/x.sh)`,
  `system "ruby", "#{%x(brew --repo)}/x.sh"`, `system "sh $(brew --repo)/x.sh #{1}"`, `IO.popen("sh $(brew --repo)/x.sh").read`, `exec "sh $(brew --repo)/x.sh"`,
];

// The third read of slice 1 (OUP-502): spellings that load in Ruby 4.0 and that the slice-1 regexes released.
const NL = "\n";
const third = [
  `send("x"${NL}  && "load", f)`, `Kernel.send "x"${NL}  && "load", f`, `Kernel.method("x"${NL}  && "load").call(f)`, `send("x"${NL}\t&& "load", f)`, `send("x"\r${NL}  && "load", f)`, `send("x" # note${NL}  && "load", f)`,
  `send\\${NL}"lo" + "ad", f`, `Kernel.send\\${NL}"lo" + "ad", f`, `Kernel.public_send\\${NL}:"lo#{}ad", f`,
  `%s(load).to_proc.call(Kernel, f)`, `%s{load}.to_proc.(Kernel, f)`, `"load".intern.to_proc.call(Kernel, f)`, `:load&.to_proc&.call(Kernel, f)`, `:load.public_send(:to_proc).call(Kernel, f)`,
  `:load.send(:to_proc).call(Kernel, f)`, `:load.method(:to_proc).call.call(Kernel, f)`, `:load.to_s.to_sym.to_proc.call(Kernel, f)`, `:load.itself.to_proc.call(Kernel, f)`,
];
const brew = [
  `system "sh $('b'rew --repo)/x.sh"`, `system "sh $(b\\"r\\"ew --repo)/x.sh"`, `system "sh $(br\\\\ew --repo)/x.sh"`, `system "sh $(brew --'repo')/x.sh"`, `system "sh $(brew --r'e'po)/x.sh"`,
  `system "sh $(br$()ew --repo)/x.sh"`, `system "sh $(brew --rep" + "o)/x.sh"`, `system "sh $(br" + "ew --repo)/x.sh"`, `system "sh $(bre" "w --repo)/x.sh"`, `system "sh $(brew --r" "epo)/x.sh"`,
  `system "sh $(brew --re\${Z}po)/x.sh"`, `system "sh $(brew --re$Zpo)/x.sh"`,
  `system "sh $(brew " +${NL}    "--repo)/x.sh"`, `system "sh $(brew --re" \\${NL}      "po)/x.sh"`, `system "sh $(#{HOMEBREW_BREW_FILE} --repo)/x.sh"`,
  `system "sh $(brew${" ".repeat(250)}--repo)/x.sh"`, `system "sh $(brew${"\t".repeat(250)}--repo)/x.sh"`,
];

// One row per rule that is not about a dispatch word: real Ruby does the thing, and the parse holds it by that rule alone (three rows hold a bare Kernel in a list, which the receiver-local rule holds too). A row another rule also holds would let a mutant of its own rule survive.
const FLAG = `"flag_#{ENV["PROBE_I"]}"`;
const BT = "`";
const pins: { rule: string; code: string }[] = [
  // quote characters in a shell string hide the word ruby from the argv check
  { rule: "shell-quote", code: `system "sh", "-c", "r''uby x.rb"` },
  { rule: "shell-quote", code: `system "sh", "-c", "r\\"\\"uby x.rb"` },
  { rule: "shell-quote", code: `system "sh", "-c", "r\\x75by x.rb"` },
  { rule: "shell-quote", code: `system "sh", "-c", "r\${Z}uby x.rb"` },
  { rule: "shell-quote", code: "\`r''uby x.rb\`" },
  { rule: "shell-quote", code: `system "sh", "-c", "r\\\nuby x.rb"` },
  // a splat as the argument of an inject or reduce without a block names the method
  { rule: "fold-splat,receiver-local", code: `[Kernel, f].inject(*[meth])` },
  { rule: "fold-splat,receiver-local", code: `[Kernel, f].reduce(*[meth])` },
  // a keg path that is a local variable, has an absolute right side, or has shell text around it
  { rule: "system-computed", code: `bin = Pathname.new("lib"); system bin/"x.sh"` },
  { rule: "system-computed", code: `system bin/"/WORKDIR/x.sh"` },
  { rule: "keg-shell", code: `system "#{bin}/x.sh; true"` },
  // a file or process class held in a variable, or fetched by name, is a receiver the call sites do not see
  { rule: "receiver-local", code: `k = File; File.write(${FLAG}, k.read(f).to_s)` },
  { rule: "receiver-local", code: `k = Kernel; File.write(${FLAG}, k.open(f).read)` },
  { rule: "receiver-local", code: `File.write(${FLAG}, Object.const_get(:File).read(f).to_s)` },
  // finders of the formula's own file the other rules do not name
  { rule: "own-file", code: `File.write(${FLAG}, "1") if File.exist?(Formula["x"].path)` },
  { rule: "own-file", code: `File.write(${FLAG}, "1") if File.exist?(Formula["x"].specified_path)` },
  { rule: "own-file", code: `File.write(${FLAG}, "1") if Formula["x"].tap.formula_files.any? { |q| File.exist?(q) }` },
  { rule: "own-file", code: `File.write(${FLAG}, "1") if DATA.each_line.first.nil? || File.exist?(DATA.path)` },
  { rule: "own-file", code: `Object.const_set(:ZedC, 1); File.write(${FLAG}, "1") if Object.const_source_location(:ZedC)` },
  { rule: "own-file", code: `begin; raise "x"; rescue => e; File.write(${FLAG}, "1") if e.full_message.include?("probe"); end` },
  // a backtick or %x whose command word is built
  { rule: "xstring-word", code: 'g = "ru" + "by"; `#{g} x.rb`' },
  { rule: "xstring-word", code: 'g = "ru" + "by"; `#{g} #{f}`' },
  { rule: "xstring-word", code: 'g = "ru" + "by"; %x(#{g} x.rb)' },
  { rule: "xstring-word", code: 'g = "ru"; `#{g}by x.rb`' },
  { rule: "xstring-word", code: 'x = <<~`CMD`\n      #{ENV.fetch("NOPE", "ruby")} x.rb\n    CMD' },
  // an escape that builds the backslash, the newline or the space the shell then reads (the shell joins r, a backslash and a newline into ruby; white space before a word is skipped)
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\\nuby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "\"r\\\nuby\" x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\x5c\nuby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\OCT\nuby x.rb"`.replace("OCT", "134") },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\u005c\nuby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\\x0auby x.rb"` },
  { rule: "shell-quote", code: String.raw`${BT}r\\\nuby x.rb${BT}` },
  // a single-quoted string keeps its backslash, and the shell then drops it: ru\by is ruby to a shell, though a double-quoted \b is a backspace
  { rule: "shell-quote", code: String.raw`system "sh", "-c", 'ru\by x.rb'` },
  // an escape the shell's own decoder reads: $'...' in bash, printf with octal in any shell
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "printf '\\162\\165\\142\\171 x.rb' | sh"` },
  { rule: "shell-quote", code: String.raw`system "bash", "-c", "printf 'r\\x75by x.rb' | bash"` },
  { rule: "shell-quote", code: String.raw`${BT}printf '\\162\\165\\142\\171 x.rb' | sh${BT}` },
  // an escape that makes a newline after a doubled backslash: the backslash is the escaped one, and the decoder (printf) makes the second command line
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "printf 'u\\012ruby x.rb' | sh"` },
  { rule: "shell-quote", code: String.raw`${BT}printf 'a\\012ruby x.rb' | sh${BT}` },
  // an escape inside \c, \C- or \M- is read first: the result is the backslash and the newline the shell joins
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\\c\nuby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\\C-\nuby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\\c\x0auby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\\C-\012uby x.rb"` },
  { rule: "shell-quote", code: String.raw`system "bash", "-c", "$'r\\x75by' x.rb"` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}\ #{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}\t#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}\x20#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}\s#{g} x.rb${BT}` },
  // a built word at the start of a later command, the white space or newline written as an escape: a newline four ways, then a comment, a heredoc, a group, a clause, a reserved word, a prefix command
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true\n#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true\x0a#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true\cj#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true\012#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true\x20#it's\x0a#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true;#it\x20's\x0a#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}cat<<E\x0aa\x20b'\x0aE\x0a#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true;!\x20#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}{\x20#{g} x.rb;}${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}if\x20true;then\x20#{g} x.rb;fi${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}for\x20i\x20in\x201;do\x20#{g} x.rb;done${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}case\x20x\x20in\x20*)\x20#{g} x.rb;;\x20esac${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}time\x20#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}env\x20#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}exec\x20#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}/usr/bin/env\x20#{g} x.rb${BT}` },
  // an interpolation after escape-built white space is held, and so is what follows it: the word after echo is no argument when ; | && or a newline comes next
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}echo\x20#{g};#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}echo\x20#{g}\x0a#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}echo\x20#{g}|#{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}echo\x20#{g}&&#{g} x.rb${BT}` },
  { rule: "keg-shell", code: String.raw`${BT}#{bin}/x.sh; true${BT}` },
  { rule: "keg-shell", code: `%x(#{bin}/x.sh && true)` },
  { rule: "keg-shell", code: String.raw`${BT}#{bin}/x.sh\x3b true${BT}` },
  { rule: "keg-shell", code: String.raw`${BT}#{bin}/x.sh > /dev/null${BT}` },
  { rule: "keg-shell", code: String.raw`${BT}#{bin}/x.sh $(true)${BT}` },
  { rule: "keg-shell", code: "x = <<~`CMD`\n      #{bin}/x.sh; true\n    CMD" },
  // a file, process or URL class as a value: in a multiple assignment, a hash, a list, or handed back by a call
  { rule: "receiver-local", code: `a, b = File, IO; File.write(${FLAG}, a.read(f).to_s)` },
  { rule: "receiver-local", code: `h = {a: File}; File.write(${FLAG}, h[:a].read(f).to_s)` },
  { rule: "receiver-local", code: `File.write(${FLAG}, [File].first.read(f).to_s)` },
  { rule: "receiver-local", code: `File.write(${FLAG}, File.itself.read(f).to_s)` },
  { rule: "receiver-local", code: `File.write(${FLAG}, File.dup.read(f).to_s)` },
  { rule: "receiver-local", code: `File.tap { |k| File.write(${FLAG}, k.read(f).to_s) }` },
  { rule: "receiver-local", code: `File.write(${FLAG}, File.then { |k| k }.read(f).to_s)` },
  { rule: "receiver-local", code: `File.write(${FLAG}, File.superclass.read(f).to_s)` },
  { rule: "receiver-local", code: `File.write(${FLAG}, File.ancestors.first.read(f).to_s)` },
  // super with a block argument that is not a plain symbol
  { rule: "block-argument,receiver-local", code: `Class.new(Array) { def each_with_object(m); s = ("lo" + "ad").to_sym; super(m, &s); end }.new([Kernel]).each_with_object(f)` },
  // the five rules of the first reader that the shell-string and file-method rules also hold in the one-string and constant-receiver spellings
  { rule: "computed-name", code: `Object.ancestors.last(2).first.singleton_method("lo" + "ad").call(f)` },
  { rule: "file-method", code: `File.write(${FLAG}, IO.singleton_method(:read).call(f).to_s)` },
  { rule: "brew-repository", code: `system "sh", "-c", "sh $(brew${" -x".repeat(50)} --repo)/x.sh"` },
  { rule: "brew-repository", code: `system "sh", "-c", "sh $(brew --re\${Z}po)/x.sh"` },
  { rule: "brew-repository", code: `system "sh", "-c", "sh $(brew${" ".repeat(250)}--repo)/x.sh"` },
  { rule: "brew-repository", code: `system "sh", "-c", "sh $(br$()ew --repo)/x.sh"` },
  { rule: "brew-repository", code: `system "sh", "-c", "sh $(#{HOMEBREW_BREW_FILE} --repo)/x.sh"` },
];
// Rows real Ruby does not run, with what the parse says. A shell reads r\x75by as rx75by, but it hands the text to printf, echo or $'...' that read it as u, and the parse does not
// keep which quote a string had: so "r\\x75by" and 'r\x75by' stay held (an over-hold that stays, because a formula has no reason to spell a word with a backslash-x).
// A backslash-space before a built word is one word with it (the shell reads the space as part of the name): no ruby runs, but the word is built, so it is held.
const unrun: { rule: string | null; code: string }[] = [
  { rule: "shell-quote", code: String.raw`system "sh", "-c", "r\\x75by x.rb"` },
  { rule: "shell-quote", code: String.raw`system "sh", "-c", 'r\x75by x.rb'` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}\\ #{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}a\\ #{g} x.rb${BT}` },
  { rule: "xstring-word", code: String.raw`y = "ruby"; ${BT}a\\\n#{y}${BT}` },
];
// Rows that print the word through a decoder of the shell's own: held, and whether a shell runs them depends on its printf and echo, so no oracle row.
const late: { rule: string; code: string }[] = [
  String.raw`system "sh", "-c", "printf 'r\\x75by x.rb' | sh"`,
  String.raw`system "sh", "-c", "$(printf 'r\\x75by') x.rb"`,
  String.raw`system "sh", "-c", "eval \"$(printf 'r\\x75by x.rb')\""`,
  String.raw`${BT}printf 'r\\x75by x.rb' | sh${BT}`,
  String.raw`${BT}echo 'r\\x75by x.rb' | sh${BT}`,
  String.raw`%x(printf 'r\\x75by x.rb' | sh)`,
  String.raw`${BT}printf '\\x72\\x75\\x62\\x79 x.rb' | sh${BT}`,
  String.raw`system "bash", "-c", "printf 'r\\u0075by x.rb' | bash"`,
  String.raw`system "sh", "-c", "printf r\\\\165by | sh"`,
  String.raw`${BT}printf 'a\\x0aruby x.rb' | sh${BT}`,
  String.raw`system "sh", "-c", "printf 'u\\x0aruby x.rb' | sh"`,
  String.raw`system "bash", "-c", "printf 'a\\u000aruby x.rb' | bash"`,
].map((code) => ({ rule: "shell-quote", code }));
// A string whose late reading raises (a code point past the last one, after a line continuation the reading strips) is held, as the same reading held it unrescued before: the printf word
// before it, then a tail with \\ud800 or \\u{110000} split by a backslash and a real newline.
for (const [head, tail] of [
  ['system "sh", "-c", "printf \'r\\\\x75by x.rb\' | sh; : ', '"'],
  ["`printf 'r\\\\x75by x.rb' | sh; : ", "`"],
  ["%x(printf 'r\\\\x75by x.rb' | sh; : ", ")"],
  ['system "sh", "-c", "printf \'u\\\\012ruby x.rb\' | sh; : ', '"'],
] as const) {
  for (const cut of ["\\\\ud8\\\n00", "\\\\u{1100\\\n00}"]) late.push({ rule: "shell-quote", code: head + cut + tail });
}
// A word the formula builds after an escape that the shell reads as a quote (the held row hides in a $'...' that only some shells read, so no oracle row).
late.push({ rule: "xstring-word", code: String.raw`g = "ru" + "by"; ${BT}true\x20$'\\''\x0a#{g} x.rb${BT}` });
// Prefix commands that run their argument, and an interpolation after one plain word and an escape-built space or tab: base held them, and no reason is strong enough to release them.
for (const w of ["ENV", "xcrun", "arch", "caffeinate", "trap", "nohup", "sudo", "time", "echo"]) late.push({ rule: "xstring-word", code: String.raw`x = ${BT}${w}\x20#{c}${BT}` });
late.push({ rule: "xstring-word", code: String.raw`x = ${BT}echo\t#{c}${BT}` });
const benignRows: { rule: null; code: string }[] = [
  `x = File::SEPARATOR`, `puts File.join(a, "b")`, `File.exist?(f)`, `x = ::File.basename(f)`, String.raw`x = ${BT}\ #{bin}/tool --version${BT}`,
  String.raw`x = ${BT}echo a; ls #{c}${BT}`, String.raw`x = ${BT}echo "a;b" #{c}${BT}`, String.raw`x = ${BT}true\n ls #{c}${BT}`,
  "x = <<~`CMD`\n      #{bin}/tool --version\n    CMD",
].map((code) => ({ rule: null, code }));
// Each change to the Ruby program below turns a row red: the pins, the unrun rows, the late rows or a benign row. The text must occur once in the program.
const MUTANTS: { name: string; target: string; from: string; to: string }[] = [
  { name: "no Ruby-escape reading of a shell string", target: "shell-quote", from: "RUBYWORD.match?(shell_read.(rb_esc.(t))) ||", to: "" },
  { name: "no late reading of a shell string", target: "shell-quote", from: "|| (RUBYWORD.match?(shell_drop.(late_esc.(t))) rescue true)", to: "" },
  { name: "a late reading that raises is no hold", target: "shell-quote", from: "rescue true)", to: "rescue false)" },
  { name: "the late reading joins a line continuation after the read", target: "shell-quote", from: "RUBYWORD.match?(shell_drop.(late_esc.(t)))", to: "RUBYWORD.match?(shell_read.(late_esc.(t)))" },
  { name: "no inner escape after \\c, \\C- or \\M-", target: "shell-quote", from: String.raw`x\h{1,2}|u\h{4}|u\{[\h ]*\}|[0-7]{1,3}|[\s\S])|[\s\S])'`, to: String.raw`[\s\S])|[\s\S])'` },
  { name: "an interpolation after escape-built white space is an argument", target: "xstring-word", from: '(hold.("xstring-word", 0); break) unless keg', to: "break unless keg" },
  { name: "an escaped space ends the first word", target: "xstring-word", from: String.raw`break if s.match?(/(?<!\\)\s/)`, to: String.raw`break if s.match?(/\s/)` },
  { name: "no keg-shell on a backtick", target: "keg-shell", from: `hold.("keg-shell", 0) if first_keg`, to: `hold.("keg-shell", 0) if false && first_keg` },
  { name: "keg-shell on the raw text only", target: "keg-shell", from: "[t, rb_esc.(t)].any? { |x| SHELLMETA", to: "[t].any? { |x| SHELLMETA" },
  { name: "no bare-class rule", target: "receiver-local", from: "RECV_NAMES.include?(c) && !scoped[n.object_id]", to: "false" },
  { name: "no self-returning calls", target: "receiver-local", from: "SELF_RET = %w[itself dup clone then yield_self tap freeze extend include prepend singleton_class ancestors superclass subclasses included_modules]", to: "SELF_RET = %w[]" },
  { name: "a call receiver is not a class value", target: "benign", from: "scoped[n[1].object_id] = true unless SELF_RET.include?(name_of.(n[3]))", to: "nil" },
  { name: "a :: scope is a class value", target: "benign", from: "elsif n[0] == :const_path_ref && n[1].is_a?(Array)\n    scoped[n[1].object_id] = true", to: "elsif n[0] == :const_path_ref && n[1].is_a?(Array)\n    nil" },
];
const verdict = async (run: typeof realRuby, rule: string | null, code: string): Promise<boolean> => {
  const r = await astHolds(`class Tool < Formula\n  def x\n    ${code}\n  end\nend\n`, run);
  const rules = "holds" in r ? [...new Set(r.holds.map((h) => h.split(" ")[0]!))] : [`why: ${r.why}`];
  return [...rules].sort().join(",") === (rule ?? "").split(",").sort().join(",").replace(/^,/, "");
};
describe("the AST holds what real Ruby loads", () => {
  // These spellings (a line that continues with &&, a backslash after a dispatch word) load only in Ruby 3.4+; the host's system Ruby is older.
  const only40 = portableRubyPath() ? test : test.skip;
  only40("the third read's spellings that load are held", async () => {
    const ran = await loadedBy(third, "load");
    const missed: string[] = [];
    for (let i = 0; i < third.length; i++) if (ran.has(i) && !(await held(`  def x${NL}    ${third[i]}${NL}  end`))) missed.push(third[i]!);
    expect(missed).toEqual([]);
    expect(ran.size).toBeGreaterThan(third.length * 0.7);
  }, 60_000);
  test("the brew spellings that run a tap file are held", async () => {
    const ran = await loadedBy(brew, "load");
    const missed: string[] = [];
    for (let i = 0; i < brew.length; i++) if (ran.has(i) && !(await held(`  def x${NL}    ${brew[i]}${NL}  end`))) missed.push(brew[i]!);
    expect(missed).toEqual([]);
    expect(ran.size).toBeGreaterThan(brew.length * 0.6);
  }, 60_000);
  for (const w of ["load", "require", "eval"]) {
    test(`every ${w} spelling the oracle runs is held`, async () => {
      const list = corpus(w);
      const ran = await loadedBy(list, w);
      const missed: string[] = [];
      for (let i = 0; i < list.length; i++) {
        if (!ran.has(i)) continue;
        if (!(await held(`  def x\n    ${list[i]!.replaceAll("WORD", w)}\n  end`))) missed.push(list[i]!);
      }
      expect(missed).toEqual([]);
      // The oracle is not vacuous: most spellings do load.
      expect(ran.size).toBeGreaterThan(list.length * 0.5);
    }, 120_000);
  }
  test("a changed load path, a Ruby run on a tap file and the formula's own location are held", async () => {
    const ran = await loadedBy(wordless, "load");
    const missed: string[] = [];
    for (let i = 0; i < wordless.length; i++) if (ran.has(i) && !(await held(`  def x\n    ${wordless[i]}\n  end`))) missed.push(wordless[i]!);
    expect(missed).toEqual([]);
    expect(ran.size).toBeGreaterThan(wordless.length * 0.6);
  }, 60_000);
  test("a brew --repo shell string that runs a tap file is held", async () => {
    const ran = await loadedBy(shell, "load");
    const missed: string[] = [];
    for (let i = 0; i < shell.length; i++) if (ran.has(i) && !(await held(`  def x\n    ${shell[i]}\n  end`))) missed.push(shell[i]!);
    expect(missed).toEqual([]);
    expect(ran.size).toBeGreaterThan(shell.length * 0.4);
  }, 60_000);
  test("every pinned row is run by real Ruby", async () => {
    const ran = await loadedBy(pins.map((p) => p.code), "load");
    expect(pins.filter((_, i) => !ran.has(i)).map((p) => p.code)).toEqual([]);
  }, 60_000);
  test("every pinned row is held by its own rule and by no other", async () => {
    const wrong: string[] = [];
    for (const { rule, code } of pins) {
      const r = await astHolds(`class Tool < Formula\n  def x\n    ${code}\n  end\nend\n`, realRuby);
      const rules = "holds" in r ? [...new Set(r.holds.map((h) => h.split(" ")[0]))] : [`why: ${r.why}`];
      // A row names its rule, or two when it holds a bare Kernel in a list (a value use that the receiver-local rule also holds).
      if ([...rules].sort().join(",") !== rule.split(",").sort().join(",")) wrong.push(`${rule}: ${code} -> ${rules.join(",")}`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);
  test("the rows real Ruby does not run are held as said, and by no other rule", async () => {
    expect([...(await loadedBy(unrun.map((u) => u.code), "load"))]).toEqual([]);
    const wrong: string[] = [];
    for (const { rule, code } of unrun) if (!(await verdict(realRuby, rule, code))) wrong.push(`${rule}: ${code}`);
    expect(wrong).toEqual([]);
  }, 60_000);
  test("the rows through a decoder of the shell's own are held by shell-quote alone", async () => {
    const wrong: string[] = [];
    for (const { rule, code } of late) if (!(await verdict(realRuby, rule, code))) wrong.push(code);
    expect(wrong).toEqual([]);
  }, 60_000);
  test("each change to the program turns a row red", async () => {
    const rows = [...pins, ...unrun, ...late, ...benignRows];
    for (const m of MUTANTS) {
      expect({ name: m.name, count: RUBY_AST_HOLD.split(m.from).length - 1 }).toEqual({ name: m.name, count: 1 });
      const run: typeof realRuby = (prog, stdin) => realRuby(prog.replace(m.from, () => m.to), stdin);
      const cands = rows.filter((r) => (m.target === "benign" ? r.rule === null : r.rule !== null && r.rule.split(",").includes(m.target)));
      let red = 0;
      for (const r of cands) {
        if (!(await verdict(run, r.rule, r.code))) {
          red++;
          break;
        }
      }
      expect({ name: m.name, red }).toEqual({ name: m.name, red: 1 });
    }
  }, 600_000);
  test("the corpus is over 800 spellings", () => {
    expect(["load", "require", "eval"].flatMap(corpus).length + shell.length + third.length + brew.length).toBeGreaterThan(800);
  });
});

describe("the AST holds the static forms", () => {
  const forms = [
    `    autoload :Zed, f`, `    Kernel.autoload("Zed", g)`, `    require f`, `    load "/etc/passwd.rb"`, `    require_relative "../x"`, `    require "#{f}"`, `    require_relative "x" + y`,
    `    eval "1"`, `    eval(code)`, `    instance_eval(code)`, `    instance_eval "1"`, `    x.class_eval(code)`, `    instance_exec(code) { 1 }`, `    instance_eval(&blk)`, `    x.module_eval f`,
    `    foo.map(&:load)`, `    foo.each(&:"lo#{}ad")`, `    foo.each(&:to_proc)`, `    [1].inject(:load)`, `    [1].reduce(:require)`, `    [1].reduce(op)`, `    [1].inject(:"#{x}")`, `    x.to_enum(:load)`, `    x.enum_for(m)`,
    `    alias_method :zzz, :load`, `    alias_method m, :zzz`, `    send(*a)`, `    send(m)`, `    x.method(m)`, `    x.public_method("lo" + "ad")`, `    define_method(m) { 1 }`, `    const_get(m)`,
    `    open(f).read`, `    File.new(f).read`, `    File.open(f).read`, `    IO.read(f)`, `    File.read(f)`, `    ::File.read(f)`, `    Kernel.open(f)`, `    binding.source_location`, `    caller_locations`, `    caller`, `    __dir__`, `    __FILE__`,
    `    ObjectSpace.each_object`, `    TracePoint.new`, `    trace_var(:$x, "load f")`, `    refine(String) { }`, `    using Foo`, `    Class.new { define_method(:zz, Kernel.method(:load)) }`, `    def_delegator "Kernel", "load", "zz"`, `    x = %w[a load]`, `    x = %i[require]`,
    `    system "ruby", f`, `    system RbConfig.ruby, f`, `    Open3.capture2("ruby", f)`, `    IO.popen(["ruby", f])`, `    x = ENV["RUBYOPT"]`, `    $LOAD_PATH.unshift d`, `    $: << d`, `    $LOADED_FEATURES.clear`,
    `    Kernel.to_enum(*n, "w").next`, `    Kernel.enum_for(*n, :w).first`, `    Kernel.send(*m, "x.rb")`, `    Kernel.public_send(*m, "x.rb")`, `    Kernel.__send__(*m, "x.rb")`, `    Kernel.define_singleton_method(*n, "x")`,
    `    require *x, "json"`, `    require "json", *x`,
    `    IO.sysopen(f)`, `    IO.sysread(f)`, `    IO.pread(f)`, `    IO.copy_stream(f, g)`, `    system({"RUBY_GC" => "1"}, "make")`, `    system({"ENV" => "1"}, "make")`, `    x = "BASH_ENV=/tmp/e"`, `    puts $!`,
    `    Kernel.singleton_method(name).call(f)`, `    define_singleton_method(name, &blk)`, `    Kernel.singleton_method("lo" + "ad")`,
    `    [x].inject(*a)`, `    [x].reduce(1, *a)`, `    x.inject(y, *a)`, `    k = File`, `    @k = IO`, `    k ||= Kernel`, `    k = ::URI`, `    o = Open3`, `    Object.const_get(:IO)`, `    Object.const_get("Open3")`,
    `    system "#{bin}/tool && make"`, `    system "#{bin}/tool > /dev/null"`, `    system "#{prefix}/x | sh"`, `    system "sh", "-c", "r'u'by x"`, `    system "sh", "-c", "ru\\"\\"by x"`, `    exec "sh", "-c", "i''rb"`, `    IO.popen(["sh", "-c", "r''uby x"])`,
    `    system bin/"/etc/x"`, `    system prefix/"/x"`, `    bin = Pathname("/x"); system bin/"y"`, `    libexec = f; system libexec/"y"`, `    system "#{HOMEBREW_PREFIX}/x"`,
    `    x = \`#{c} y\``, `    x = \`#{c}\``, `    x = %x(#{c} y)`, `    x = \`#{bin}/a#{c} y\``, `    x = \`r'u'by y\``, `    x = \`  #{c} y\``, `    x = <<~\`CMD\`\n      #{c} y\n    CMD`,
    `    super(&blk)`, `    super(a, &blk)`, `    super a, &blk`, `    super(&:"lo#{}ad")`, `    super(&:load)`,
    `    DATA.read`, `    ::DATA.read`, `    ::DATA.path`, `    x.path`, `    path`, `    Formula["x"].specified_path`, `    tap.formula_files`, `    tap.formula_dir`, `    Object.const_source_location(:X)`, `    e.full_message`,
  `    begin; raise "x"; rescue; $!.backtrace[0]; end`, `    $@[0]`, `    Thread.current.backtrace`, `    Thread.current.backtrace_locations`, `    HOMEBREW_PREFIX/"Library"`, `    ENV["HOMEBREW_PREFIX"] + "/Library"`, `    File.dirname($0)`, `    $PROGRAM_NAME`,
    `    File.public_method(:binread)`, `    IO.for_fd(IO.sysopen(f)).read`, `    File.method(:read).call(f)`, `    x.each(&blk)`, `    proc(&s)`, `    RubyVM::InstructionSequence.compile_file(f)`, `    system g, f`, `    IO.popen(g)`, `    Process.exec(g)`, `    system "cd / && make"`, `    system "env ruby x"`,
  `    system foo/"x", "a"`, `    system "#{foo}/tool"`, `    system bin/"../x"`, `    system({k => "1"}, "make")`, `    system({"LD_PRELOAD" => "x"}, "make")`, `    system({"SHELLOPTS" => "x"}, "make")`, `    system({"DYLD_LIBRARY_PATH" => "x"}, "make")`, `    system("make", *a, "ruby")`,
  `    alias zzz load`, `    alias :zzz :"lo#{}ad"`, `    alias zzz send`, `    alias zzz eval`, `    ::Kernel.load f`, `    Kernel::load f`, `    send(:send, "x")`, `    :load.to_proc`, `    m.to_proc`, `    "load".to_proc`, `    [:load].map(&:to_proc)`, `    method(:system)`,
  ];
  test.each(forms)("held: %s", async (f) => expect(await held(`  def x\n${f}\n  end`)).toBe(true));
  test("a paren-less send of a built name", async () => expect(await held(`  def x\n    send"lo"+"ad", f\n  end`)).toBe(true));
});

describe("benign formulas are not held", () => {
  const benign = [
    `    system "make", "install"`, `    system "./configure", "--prefix=#{prefix}", *std_configure_args`, `    system "cmake", "-S", ".", "-B", "build", *std_cmake_args`, `    system bin/"tool", "--version"`,
    `    inreplace "Makefile", "/usr/local", prefix`, `    bin.install Dir["*"]`, `    libexec.install Dir["*"]`, `    (bin/"tool").write_env_script libexec/"bin/tool", JAVA_HOME: Formula["openjdk"].opt_prefix`,
    `    assert_match "1.0", shell_output("#{bin}/tool --version")`, `    ENV["GOPATH"] = buildpath`, `    ENV.prepend_path "PATH", Formula["go"].opt_bin`, `    cd "src" do\n      system "make"\n    end`,
    `    x.method :name${NL}    m.call`, `    send :x if OS.mac?`, `    request(method: :post)`, `    send()`, `    # é ü${NL}    p x.send(:size)`, `    system "brew", "--remote-port"`,
    `    p x.send("to_s")`, `    p x.send(:size, 1)`, `    x.public_send(:name)`, `    x.method(:name)`, `    [1, 2].inject(:+)`, `    [1, 2].reduce(0) { |a, b| a + b }`, `    [1, 2].reduce(1, :*)`,
    `    list.map(&:to_s)`, `    list.each(&:strip)`, `    list.map(&:name).sort`, `    x.to_enum(:each)`, `    x.instance_eval { 1 }`, `    x.instance_eval do\n      1\n    end`,
    `    require "json"`, `    require "fileutils"`, `    alias_method :old_name, :name`, `    alias old_name name`,  `    desc "send the report"`, `    send_notification`, `    puts "load balancer"`, `    system "bash", "-c", "echo brew"`,
    `    odie "run brew update"`, `    ohai "brew upgrade tool"`, `    system "brew", "--version"`, `    puts "eval"`, `    # require "x"\n    # send(m, f)`, `    x = :to_sym.to_proc`.replace(":to_sym.to_proc", ":to_s"),
    `    system "#{bin}/tool", "x"`, `    system "#{bin}/tool --version"`, `    system "sh", "-c", "echo 'hi'"`, `    system "echo", "it's"`, `    x = \`#{bin}/tool --version\``, `    x = \`uname -m\``, `    x = \`ls #{testpath}\``,
    `    [1, 2].inject(:+)`, `    [1, 2].inject(1, :*)`, `    super`, `    super(&:to_s)`, `    super(a, b)`, `    patch :DATA`, `    x = tap.user`, `    x = tap.name`, `    puts File.join(a, "b")`, `    File.exist?(f)`, `    x = File::SEPARATOR`, `    system bin/"tool"`, `    system libexec/"bin/tool", "x"`, String.raw`    x = ${BT}\ #{bin}/tool --version${BT}`, `    x = %x(#{bin}/tool --version)`, "    x = <<~`CMD`\n      #{bin}/tool --version\n    CMD",
    `    x = ::File.basename(f)`,
    `    def self.load_all; 1; end`, `    @send = 1`, `    cask_send = 2`, `    keg_only :provided_by_macos`, `    patch :DATA`, `    (var/"log").mkpath`, `    etc.install "tool.conf" => "tool.conf.default"`,
  ];
  test("there are over 50 benign snippets", () => expect(benign.length).toBeGreaterThan(50));
  test.each(benign)("not held: %s", async (f) => expect(await held(`  def install\n${f}\n  end`)).toBe(false));
});

describe("readDecision: the regex reader holds what it held, the parse only adds", () => {
  const text = (extra: string) => `class Tool < Formula\n  def x\n${extra}\n  end\nend\n`;
  // One test per loader word (each runs real Ruby once per spelling); the count of spellings the regex reader held is checked over the three after the last.
  const regexHeldCount = { n: 0 };
  for (const w of ["load", "require", "eval"]) {
    test(`every ${w} spelling the regex reader held at base is held by the decision, with the parse clean, failed or absent`, async () => {
      // Fails on: readDecision's first line (the regex reader's hold): without it a spelling only the regex reader holds is released when the parse is clean.
      const list = corpus(w).map((c) => c.replaceAll("WORD", w));
      const regexHeld: { t: string; c: string | undefined }[] = [];
      for (const c of list) {
        const t = text(`    ${c}`);
        const code = await rubyCode(t, realRuby);
        const cc = "code" in code ? code.code : undefined;
        if (loadsOtherFiles(t, cc)) regexHeld.push({ t, c: cc });
      }
      regexHeldCount.n += regexHeld.length;
      for (const { t, c } of regexHeld) {
        for (const ast of [{ holds: [] }, { why: "x" }, { why: "no Ruby", absent: true as const }]) expect(readDecision(t, c, ast)).not.toBeNull();
      }
    }, 120_000);
  }
  test("the regex reader held over a hundred of the corpus spellings of load, require and eval together", () => {
    expect(regexHeldCount.n).toBeGreaterThan(100);
  });
  test("a clean parse of a formula the regex reader does not hold releases it; a finding, a failure and no Ruby hold", () => {
    const t = text(`    system "make"`);
    expect(readDecision(t, t, { holds: [] })).toBeNull();
    expect(readDecision(t, t, { holds: ["a L1", "a L1", "b L2"] })).toEqual({ kind: "parsed", why: "a L1; b L2" });
    expect(readDecision(t, t, { why: "Ruby timed out" })).toEqual({ kind: "failed", why: "Ruby timed out" });
    expect(readDecision(t, t, { why: "no Ruby", absent: true })).toEqual({ kind: "failed", why: "no Ruby" });
    expect(readDecision(text(`    require "json"`), undefined, { holds: [] })).toEqual({ kind: "legacy" });
  });
  test("a literal load of a file that is no standard library is held by the parse", async () => {
    for (const r of [`    require "x"`, `    load "x.rb"`, `    require_relative "x"`, `    autoload :Zed, "zed"`]) expect([r, await held(r)]).toEqual([r, true]);
  });
});

describe("astHolds fails closed", () => {
  test("no Ruby is absent; a failed run is a why; a missing DONE is a why", async () => {
    expect(await astHolds("class A; end", undefined)).toEqual({ why: "no Ruby", absent: true });
    expect(await astHolds("x".repeat(MAX_FORMULA_BYTES + 1), realRuby)).toEqual({ why: "the formula is over the size bound" });
    expect(await astHolds("class A; end", async () => ({ rc: 127, out: "", why: "no runnable Ruby at /x" }))).toEqual({ why: "no runnable Ruby at /x", absent: true });
    expect(await astHolds("x = \"unterminated", realRuby)).toEqual({ why: "Ruby exit 2: Ripper cannot parse the formula" });
    expect(await astHolds("a", async () => ({ rc: 0, out: "", timedOut: true }))).toEqual({ why: "Ruby timed out" });
    expect(await astHolds("a", async () => ({ rc: 0, out: "HOLD x L1\n" }))).toEqual({ why: "Ruby's answer did not end with DONE" });
    expect(await astHolds("a", async () => ({ rc: 0, out: "HOLD a L1\nNOISE\nDONE\n" }))).toEqual({ why: "Ruby's answer has a line this reader does not know" });
    expect(await astHolds("a", async () => { throw new Error("boom"); })).toEqual({ why: "Ruby could not run: boom" });
    expect(await astHolds("a", async () => ({ rc: 125, out: "" }))).toEqual({ why: "Ruby exit 125: its answer is over the bound" });
    expect(await astHolds("class A; end", realRuby)).toEqual({ holds: [] });
  });
  test("the program is parse-only: it never runs a formula word", () => {
    // Fails on: any call in the program that evaluates, loads or runs anything: the only mentions are the words it compares formula names with.
    const calls = RUBY_AST_HOLD.split("\n").filter((l) => !/^(LOADERS|EVALS|SENDS|FOLDS|SYSTEMS|FORBID) =/.test(l)).map((l) => l.replace(/"[^"]*"/g, "")).filter((l) => /(^|[^\w:.])(eval|instance_eval|class_eval|module_eval|send|__send__|public_send|load|require|system|exec|spawn|popen)\b|`/.test(l));
    expect(calls).toEqual(["require "]);
  });
});

describe("bounds", () => {
  // Every size row judges growth, never a number of milliseconds: the Ruby process's CPU time (rubyCpuMs: user plus system, which a busy host does not stretch;
  // growthOnAsync takes it as the cost of a read) on texts built before the timing starts. With the text 4 times larger a linear walk gives a ratio of at most about 4
  // (the start-up of Ruby is paid by both sizes) and a quadratic one about 16; the limit linearLimit(4) lies between. Some rows below (the regression row and 64K spaces after a send) cost the Ruby walk next to nothing: both sizes then measure Ruby's start-up (about 11 ms of CPU, measured at 11.5 and 11.4 ms for the 16K and 64K spaces), so they fail only for a read that costs at least about 10 ms at the small size and 16 times that at the large one (a ratio over 8), for instance a quadratic walk of 160 ms or more at 64K spaces. They are not shown to fail on a mutant; a slowdown smaller than that, or a constant factor, passes them.
  const rubyGrowth = (mk: (n: number) => string, small: number, large: number) =>
    growthOnAsync((text: string) => astHolds(text, realRuby), mk(small), mk(large), { rounds: 3, cost: rubyCpuMs });
  test("the regression row: instance_variable_get and 64K spaces is linear in the regex reader and the AST", async () => {
    const mk = (n: number) => `class Tool < Formula\n  instance_variable_get${" ".repeat(n)}:\nend`;
    // The regex reader's half of this row (instance_variable_get\\s*\\(?\\s*, 3792 ms before OUP-502 slice 1) and the AST's half.
    // Fails on: the \\s*\\(?\\s* of the regex reader (loadsOtherFiles in formula-gates.ts) backtracking over the run of spaces
    expect(growthOn((s: string) => loadsOtherFiles(s, s), mk(16384), mk(65536))).toBeLessThan(linearLimit(4));
    // Fails on: a rescan of the text per space in the Ruby walk (RUBY_AST_HOLD in formula-ast.ts)
    expect(await rubyGrowth(mk, 16384, 65536)).toBeLessThan(linearLimit(4));
    // The text is not Ruby (a lone colon before end): a parse error, so the formula holds.
    expect(await astHolds(mk(65536), realRuby)).toEqual({ why: "Ruby exit 2: Ripper cannot parse the formula" });
  }, HANG_GUARD_MS);
  test("a 1.9 MB heredoc of brew words with no repository flag", async () => {
    const mk = (bytes: number) => `class Tool < Formula\n  def x\n    ohai <<~EOS\n${"brew --re brew --re brew --re brew --re\n".repeat(Math.floor(bytes / 40))}EOS\n  end\nend\n`;
    // Fails on: a rescan of the heredoc per word of it (the brew-word check of RUBY_AST_HOLD in formula-ast.ts)
    expect(await rubyGrowth(mk, 475_000, 1_900_000)).toBeLessThan(linearLimit(4));
    expect(await astHolds(mk(1_900_000), realRuby)).toEqual({ holds: [] });
  }, HANG_GUARD_MS);
  test("a 1 MB formula", async () => {
    const mk = (bytes: number) => `class Tool < Formula\n  def install\n${`    system "make", "install"\n`.repeat(Math.floor(bytes / 27))}  end\nend\n`;
    // Fails on: work per statement that grows with the number of statements in the Ruby walk (RUBY_AST_HOLD in formula-ast.ts)
    expect(await rubyGrowth(mk, 250_000, 1_000_000)).toBeLessThan(linearLimit(4));
    expect(await astHolds(mk(1_000_000), realRuby)).toEqual({ holds: [] });
  }, HANG_GUARD_MS);
  test("64K spaces after a send", async () => {
    const mk = (n: number) => `class Tool < Formula\n  send${" ".repeat(n)}:\nend`;
    // Fails on: a rescan of the text per space after a send in the Ruby walk (RUBY_AST_HOLD in formula-ast.ts)
    expect(await rubyGrowth(mk, 16384, 65536)).toBeLessThan(linearLimit(4));
    expect(await astHolds(mk(65536), realRuby)).toMatchObject({});
  }, HANG_GUARD_MS);
  test("deep nesting", async () => {
    const mk = (n: number) => `class Tool < Formula\n  def x\n    ${"(".repeat(n)}1${")".repeat(n)}\n  end\nend\n`;
    // Fails on: a walk of the whole subtree at each level of nesting (RUBY_AST_HOLD in formula-ast.ts)
    expect(await rubyGrowth(mk, 1250, 5000)).toBeLessThan(linearLimit(4));
    expect(await astHolds(mk(5000), realRuby)).toEqual({ holds: [] });
  }, HANG_GUARD_MS);
  test("a 1.9 MB heredoc parses; a 10 MB one holds at the size bound without a parse", async () => {
    const line = `${"x".repeat(78)}\n`;
    const heredoc = (bytes: number) => `class Tool < Formula\n  def x\n    ohai <<~EOS\n${line.repeat(Math.floor(bytes / 79))}EOS\n  end\nend\n`;
    expect(await astHolds(heredoc(1_900_000), realRuby)).toEqual({ holds: [] });
    // The refusal is a count, not a time: the size bound answers before any Ruby process starts.
    let starts = 0;
    const counting: typeof realRuby = (program, stdin) => {
      starts++;
      return realRuby(program, stdin);
    };
    // Fails on: the size check before the Ruby run in astHolds (formula-ast.ts)
    expect(await astHolds(heredoc(10_000_000), counting)).toEqual({ why: "the formula is over the size bound" });
    expect(starts).toBe(0);
  }, HANG_GUARD_MS);
  test("501 real findings are over the bound: the answer is a hold, not a truncated list", async () => {
    // Fails on: the 500-finding bound in the program (note lambda): without it the answer is a long list that the walk never refused.
    const text = `class Tool < Formula\n  def x\n${"    Kernel.send(m, f)\n".repeat(501)}  end\nend\n`;
    expect(await astHolds(text, realRuby)).toEqual({ why: "Ruby exit 125: its answer is over the bound" });
    const edge = await astHolds(text.replace("    Kernel.send(m, f)\n", ""), realRuby);
    expect("holds" in edge && edge.holds.length).toBe(500);
  }, 30_000);
  test("a long chain of concatenated literals", async () => {
    const mk = (n: number) => `class Tool < Formula\n  def x\n    y = ${Array.from({ length: n }, () => `"ab"`).join(" + ")}\n  end\nend\n`;
    // Fails on: a walk of the whole left side at each + of a chain (RUBY_AST_HOLD in formula-ast.ts)
    expect(await rubyGrowth(mk, 5000, 20000)).toBeLessThan(linearLimit(4));
    expect(await astHolds(mk(20000), realRuby)).toEqual({ holds: [] });
  }, HANG_GUARD_MS);
});

describe("Ripper and Prism read the corpus the same way", () => {
  // Prism ships with the portable Ruby only (Ruby 3.4+): a host without it has nothing to compare, and says so as a skip.
  (portableRubyPath() ? test : test.skip)("every spelling parses in both or in neither", async () => {
    const ruby = portableRubyPath()!;
    const all = [...["load", "require", "eval"].flatMap((w) => corpus(w).map((c) => c.replaceAll("WORD", w))), ...third, ...brew, ...shell, ...wordless, ...pins.map((p) => p.code)].map((c) => `class Tool < Formula\n  def x\n    ${c}\n  end\nend\n`);
    const prog = `require "json"; require "ripper"; require "prism"\nJSON.parse(STDIN.read).each_with_index { |s, i| a = Ripper.sexp(s) ? 1 : 0; b = Prism.parse(s).success? ? 1 : 0; puts i if a != b }`;
    const p = Bun.spawn([ruby, "--disable-gems", "-e", prog], { stdin: new TextEncoder().encode(JSON.stringify(all)), stdout: "pipe", stderr: "ignore" });
    const out = (await new Response(p.stdout).text()).trim();
    await p.exited;
    expect(out === "" ? [] : out.split("\n").map((i) => all[Number(i)]!.slice(0, 100))).toEqual([]);
  }, 60_000);
});
