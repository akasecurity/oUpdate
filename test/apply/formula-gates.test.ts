// The deterministic formula gates, ported from the previous updater's helpers.
import { afterAll, describe, expect, test } from "bun:test";
import { artifactKind, formulaDeps, formulaUrls, linkTarget, loadsOtherFiles, namedTapFiles, namesFile, otherTapFiles, dynamicPath, portableRuby, rubyCode, supportFilesChanged, urlOrigin } from "../../src/apply/formula-gates.ts";
import { cleanupFixtures, realRuby } from "./tap-fixture.ts";
import { lapTimer } from "../machine-speed.ts";

afterAll(cleanupFixtures);
const codeOf = async (text: string) => {
  const c = await rubyCode(text, realRuby);
  return "code" in c ? c.code : undefined;
};
const reads = async (text: string) => loadsOtherFiles(text, await codeOf(text));

const PREBUILT = "https://github.com/example/tool/releases/download/v1.1/tool-darwin-arm64.tar.gz";
const SOURCE = "https://github.com/example/tool/archive/refs/tags/v1.1.tar.gz";

describe("formulaUrls", () => {
  test("top-level urls, including on_arm blocks; not resource, patch, head or livecheck blocks", () => {
    const rb = `class Tool < Formula
  url "${PREBUILT}"
  on_arm do
    url '${SOURCE}'
  end
  resource "extra" do
    url "https://elsewhere.example/x.tar.gz"
  end
  head do
    url "https://github.com/example/tool.git"
  end
  livecheck do
    url :stable
  end
  patch do
    url "https://patches.example/p.diff"
  end
  url("https://mirror.example/tool.tgz")
end`;
    expect(formulaUrls(rb)).toEqual([PREBUILT, SOURCE, "https://mirror.example/tool.tgz"]);
  });
  test("an empty url is dropped", () => {
    expect(formulaUrls(`  url ""\n  url "${PREBUILT}"`)).toEqual([PREBUILT]);
  });
  test("a nested do block inside a skipped block is skipped too", () => {
    const rb = `  resource "a" do\n    on_arm do\n      url "https://x.example/a"\n    end\n    url "https://x.example/b"\n  end\n  url "${PREBUILT}"`;
    expect(formulaUrls(rb)).toEqual([PREBUILT]);
  });
});

describe("urlOrigin", () => {
  for (const [url, want] of [
    [PREBUILT, "github.com/example/tool"],
    ["https://codeload.github.com/Example/Tool.git/tar.gz/v1", "github.com/example/tool"],
    ["https://www.github.com/example/tool/archive/v1.tar.gz?x=1", "github.com/example/tool"],
    ["https://releases.example.com/tool/1.0/tool.zip", "releases.example.com/tool"],
    ["https://Releases.Example.com", "releases.example.com/"],
    ["https://github.com/foo", "github.com/foo/foo"],
  ] as const) {
    test(`${url} → ${want}`, () => expect(urlOrigin(url)).toBe(want));
  }
});

describe("formulaDeps", () => {
  test("depends_on and uses_from_macos in either quote style, with or without parentheses; symbols are not formulae", () => {
    const rb = `  depends_on "openssl@3"\n  depends_on 'evil/tap/x'\n  depends_on("xz")\n  uses_from_macos "zlib"\n  depends_on :macos\n  depends_on xcode: :build\n  depends_on "openssl@3" => :build`;
    expect(formulaDeps(rb)).toEqual(["evil/tap/x", "openssl@3", "xz", "zlib"]);
  });
});

describe("artifactKind", () => {
  for (const [url, want] of [
    [PREBUILT, "prebuilt"],
    [SOURCE, "source"],
    ["https://x.example/tool.tar.xz", "source"],
    ["https://x.example/tool.tgz", "source"],
    ["https://github.com/example/tool.git", "source"],
    ["https://x.example/tool.zip", "prebuilt"],
    ["https://x.example/tool.dmg", "prebuilt"],
    ["https://x.example/tool.pkg", "prebuilt"],
    ["https://x.example/tool-1.0.arm64_sonoma.bottle.tar.gz", "source"],
    ["https://x.example/tool.bottle.json", "prebuilt"],
    // OUP-631: an empty url, and a url that is no archive and no prebuilt shape, are not read as source: a missing or unrecognised kind is unknown.
    ["", "unknown"],
    ["https://x.example/tool", "unknown"],
    ["https://github.com/example/tool/raw/v1.1/tool", "unknown"],
    ["https://x.example/tool.exe", "unknown"],
    ["https://x.example/tool.tar.bz2", "source"],
    ["https://x.example/tool.tar.zst", "source"],
    ["https://x.example/tool.tbz2", "source"],
    ["https://x.example/tool.txz", "source"],
    ["https://github.com/example/tool/archive/refs/heads/main", "source"],
    // OUP-631 round 2: a url the parent called prebuilt stays prebuilt (the prebuilt shapes are tested before the wider archive list).
    ["https://github.com/example/tool/raw/v1.1/tool-darwin-arm64.tar.zip", "prebuilt"],
    ["https://x.example/tool.tar.dmg", "prebuilt"],
    ["https://x.example/tool.tar.pkg", "prebuilt"],
    ["https://x.example/tool-1.0.arm64_sonoma.bottle.tar", "prebuilt"],
    ["https://x.example/tool-1.0.arm64_sonoma.bottle.tar.bz2", "prebuilt"],
    ["https://x.example/tool-1.0.arm64_sonoma.bottle.tbz", "prebuilt"],
    ["https://x.example/tool-1.0.arm64_sonoma.bottle.txz", "prebuilt"],
    ["https://x.example/tool-1.0.arm64_sonoma.bottle.tar.zst", "prebuilt"],
    // A query or a fragment after the name, and capitals, do not change the kind (outside a release too).
    ["https://x.example/tool-1.1.tar.gz?download=1", "source"],
    ["https://x.example/tool-1.1.TAR.GZ", "source"],
    ["https://x.example/tool-1.1.tgz#sha256=abc", "source"],
    ["https://x.example/tool-1.1.tar.bz2?x=1", "source"],
    ["https://x.example/tool.zip?raw=1", "prebuilt"],
    ["https://x.example/Tool.DMG", "prebuilt"],
    // Held on purpose (a manual review): a bare compressed file, other archive formats, and the hosts' generated-archive paths.
    ["https://x.example/tool-1.1.gz", "unknown"],
    ["https://x.example/tool.tar.foo", "unknown"],
    ["https://x.example/tool-1.1.7z", "unknown"],
    ["https://x.example/tool-1.1.jar", "unknown"],
    ["https://github.com/example/tool/tarball/v1.1", "unknown"],
    ["https://github.com/example/tool/zipball/v1.1", "unknown"],
    ["https://codeload.github.com/example/tool/tar.gz/refs/tags/v1.1", "unknown"],
    ["https://sourceforge.net/projects/tool/files/1.1/download", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-1.1.tar.gz", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-1.1-bin.tar.gz", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/tool", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-1.1-source.tar.xz", "source"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-2-src.zip", "source"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-macos-universal.tar.gz", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-2-mac.tar.gz", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-2-mac-x64.tar.gz", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool_2_intel.tgz", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool_Darwin_x86_64.tgz", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-darwin-arm64.tar.gz?raw=1", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/x86%5F64-tool.tar.gz", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool.dmg", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/tool.dmg?raw=1", "prebuilt"],
    ["https://github.com/example/tool/releases/download/v1.1/unmac-1.0.tar.gz", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/tool-1.0-intelligence.tar.gz", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/universal-ctags-6.1.tar.gz", "unknown"],
    ["https://github.com/example/tool/releases/download/v1.1/apple-fs-1.0.tar.gz", "unknown"],
  ] as const) {
    test(`${url} → ${want}`, () => expect(artifactKind(url)).toBe(want));
  }
});

describe("artifactKind: the release path is read from the url without its query and fragment", () => {
  test.each([
    ["https://example.org/tool-src.zip?ref=/releases/download/", "prebuilt"],
    ["https://example.org/tool-src.zip#/releases/download/x", "prebuilt"],
  ] as const)("%s → %s, as without the query", (url, want) => {
    // Fails on: the "/releases/download/" test running on the whole url (formula-gates.ts): a query that names the release path turned a .zip into source,
    // and a listed upstream tap would take its source path.
    expect(artifactKind(url)).toBe(want);
    expect(artifactKind(url)).toBe(artifactKind(url.split(/[?#]/)[0]!));
  });
  test("a url that is no release and no known shape stays unknown whatever its query names (a guard: it was unknown before the fix too)", () => {
    expect(artifactKind("https://example.org/dl/tool.bin?x=/releases/download/tool-src.tar.gz")).toBe("unknown");
  });
  test("a real release asset with a query keeps its kind", () => {
    expect(artifactKind("https://github.com/example/tool/releases/download/v1.1/tool-1.1-src.tar.gz?raw=1")).toBe("source");
  });
});

describe("artifactKind: the release and archive paths are read from the url's path, not its host", () => {
  test.each([
    ["https://releases/download/tool-src.zip", "prebuilt"],
    ["https://releases/download/v1/tool-1.0-src.tar.gz", "source"],
    ["https://archive/tool.zip", "prebuilt"],
    ["https://archive/x/tool.bin", "unknown"],
  ] as const)("%s → %s: a host named releases or archive is not a path", (url, want) => {
    // Fails on: the "/releases/download/" and "/archive/" tests running on the url text (formula-gates.ts): a host of that single label read as the path,
    // so a .zip on such a host was a release asset that names its source, or an archive.
    expect(artifactKind(url)).toBe(want);
  });
  test.each([
    "https://github.com/o/r\\releases\\download\\v1\\tool-src.zip",
    "https://h/x/archive\\tool.zip",
    "https://h/x/archi\tve/tool.zip",
    "https://h/x/archive/tool.zip ",
    "https://h/x/tool.zip\u0001",
    "\u0000https://h/x/tool.zip",
  ])("a url with a backslash, whitespace or a control character is unknown: the parser and the download would not read the same path (%s)", (url) => {
    // Fails on: the url being read with no such guard (formula-gates.ts). The old substring reading called most of these an archive or a .zip (the url with a
    // trailing \u0001 was unknown there too: that row guards the parser), and the URL parser alone would turn a backslash into "/" and strip what leads or trails.
    expect(artifactKind(url)).toBe("unknown");
  });
  test.each([
    "https://github.com/o/r/releases/download/%2e%2e/tool-1.0.tar.gz",
    "https://h/archive/%2E%2E/tool.zip",
    "https://h/x/.%2e/archive/tool.zip",
  ])("a url with an escaped dot (%%2e) is unknown: the parser resolves it as a dot segment, while a download sends it as written (%s)", (url) => {
    // Fails on: the url being read with no such guard (formula-gates.ts): the old substring reading called the archive rows source, and the URL parser alone
    // would resolve %2e%2e and .%2e as dot segments, which curl sends as written. (The release row is unknown on the old reading too; it guards the parser.)
    expect(artifactKind(url)).toBe("unknown");
  });
  test("a real release or archive path keeps its kind", () => {
    expect(artifactKind("https://github.com/example/tool/releases/download/v1.1/tool-1.1-src.tar.gz")).toBe("source");
    expect(artifactKind("https://github.com/example/tool/releases/download/v1.1/tool-darwin-arm64.zip")).toBe("prebuilt");
    expect(artifactKind("https://github.com/example/tool/archive/refs/tags/v1.1.zip")).toBe("source");
  });
});

describe("artifactKind: a name with both a source and a platform marker (OUP-568 a)", () => {
  const base = "https://github.com/example/tool/releases/download/v1.1/";
  test.each(["tool-src-darwin-arm64.tar.gz", "tool-sources-x86_64.tar.gz", "tool-source-macos.tar.gz", "tool-1.1-src-amd64.zip", "tool-src.dmg", "tool-source.pkg"])("%s is unknown, not source: it may be either", (name) => {
    // Fails on: the src test running before the platform test in artifactKind (formula-gates.ts): a prebuilt asset that names its source was sent to the upstream-tap approval.
    expect(artifactKind(base + name)).toBe("unknown");
  });
  test("a source marker alone is still source, a platform marker alone still prebuilt", () => {
    expect(artifactKind(`${base}tool-1.1-src.tar.gz`)).toBe("source");
    expect(artifactKind(`${base}tool-1.1-darwin-arm64.tar.gz`)).toBe("prebuilt");
  });
});

describe("supportFilesChanged", () => {
  test("formulae, casks, docs and tooling brew never loads are fine; files brew loads or resolves names with are named", () => {
    expect(
      supportFilesChanged([
        "Formula/tool.rb", "HomebrewFormula/x.rb", "Casks/app.rb", ".github/workflows/ci.yml", "README.md", "docs/a.md", "LICENSE", "LICENSE.txt",
        "util/foo.go", "Makefile", ".gitignore", "scripts/post.py", "test/x_test.go", "sub/data.json",
        "cmd/evil.rb", "cmd/x.sh", "lib/helper.rb", "lib/data.txt", "Library/x.txt", "tap_migrations.json", "formula_renames.json",
        "audit_exceptions/a.json", "style_exceptions/b.txt", "Aliases/tool", ".brew/x", "sub/thing.rb", "LICENSE.rb", "",
      ]),
    ).toEqual([
      "cmd/evil.rb", "cmd/x.sh", "lib/helper.rb", "lib/data.txt", "Library/x.txt", "tap_migrations.json", "formula_renames.json",
      "audit_exceptions/a.json", "style_exceptions/b.txt", "Aliases/tool", ".brew/x", "sub/thing.rb", "LICENSE.rb",
    ]);
  });
  test("tooling alone (util/foo.go and a Makefile) holds nothing", () => {
    expect(supportFilesChanged(["util/foo.go", "Makefile"])).toEqual([]);
  });
  test("matching ignores case (APFS loads CMD/ as cmd/): mixed-case kept paths are named, and so is a .rb in a mixed-case formula directory", () => {
    expect(supportFilesChanged(["CMD/x.sh", "Aliases/t", "aliases/t", "Lib/x", "sub/Thing.RB", "Tap_Migrations.JSON", "formula/tool.rb", "CASKS/app.rb"])).toEqual([
      "CMD/x.sh", "Aliases/t", "aliases/t", "Lib/x", "sub/Thing.RB", "Tap_Migrations.JSON", "formula/tool.rb", "CASKS/app.rb",
    ]);
  });
  test("a bare cmd, lib or Aliases (a symlink or a submodule there, as git lists it) is named; a bare Formula is not support", () => {
    expect(supportFilesChanged(["cmd", "lib", "Aliases", "Library", "cmdx", "libexec/x", "Formula/x.rb"])).toEqual(["cmd", "lib", "Aliases", "Library"]);
  });
  test("a file a loadable symlink reaches holds the update; the same file with no such link does not", () => {
    const changed = ["scripts/x.sh", "tools/a", "Tools/B", "toolsx/c", "util/foo.go"];
    expect(supportFilesChanged(changed, false, ["scripts/x.sh", "tools"])).toEqual(["scripts/x.sh", "tools/a", "Tools/B"]);
    expect(supportFilesChanged(changed, false, [])).toEqual([]);
    expect(supportFilesChanged(changed, false, [""])).toEqual(changed);
  });
  test("a changed submodule or link that holds a linked path is reached (vendor holds the root vendor/bin)", () => {
    expect(supportFilesChanged(["vendor", "vend", "vendor/bin/x"], false, ["vendor/bin"])).toEqual(["vendor", "vendor/bin/x"]);
  });
  test("a source-built formula may build this repository: tooling and source files still hold it", () => {
    expect(supportFilesChanged(["util/foo.go", "Makefile", "README.md", "LICENSE", ".github/x.yml", "Formula/tool.rb"], true)).toEqual(["util/foo.go", "Makefile"]);
  });
});

describe("loadsOtherFiles", () => {
  for (const line of [
    `  require_relative "helper"`, `  Kernel.require "json"`, `  load "x.rb"`, `  instance_eval IO.read("#{__FILE__}/../x.rb")`,
    `  LIST = File.readlines(buildpath/"x")`, `  HELPER = Pathname.new("x")`, `  eval "1"`, `  class_eval File.binread(File.dirname(__FILE__)+"/x")`,
    `  module_eval(IO.binread(x))`, `  send(:require, x)`, `  File.foreach("x") { }`, `  p __dir__`,
    `    system tap.path/"scripts/post.sh"`, `    Tap.fetch("example/tool")`, `    cp HOMEBREW_LIBRARY/"x", prefix`, `    cd path.dirname`,
    `    x = path.parent/"scripts"`, `  autoload :Helper, "helper"`, `    system "ruby", "-e", "load %(#{path}/../../lib/x.rb)"`,
    `    Tap::Cask.x`, `    p TAP_DIRECTORY`, `    system "x", tap`, `    s = File.expand_path("../x", __dir__)`,
    `    system path/"../scripts/post.sh"`, `    system tap&.path/"scripts/post.sh"`, `    system "#{HOMEBREW_REPOSITORY}/Library/Taps/example/homebrew-tool/x.sh"`,
    `    load"scripts/post"`, `    __send__(:load, "x")`, `    public_send(:require, "x")`, `    p path.realpath`,
    `    self.tap.path.find { |f| system f if f.extname == ".sh" }`, `    p formula.tap.path`, `    cd self.path.dirname`,
    `    public_send("load", f)`, `    (HOMEBREW_PREFIX/"Library"/"Taps").glob("*")`, `    system "#{__dir__}/helpers/post.sh"`,
    `  def caveats\n    <<~EOS\n      don't\n    EOS\n  end\n  require "x"`,
    `    bin.install @tap.path/"bin/x"`, `    p @path`, `    p ::Tap.fetch("me/t").path`, `    p Formula["me/t/y"].path`,
    `    p Formulary.factory(n).path`, `    p send(:tap)`, `    m = method(:path)`, `    p instance_variable_get(:@tap)`,
    `    x.tap(&blk)`, `    x.tap &blk`, `    p Formula["me/t/y"]\n      .path`,
    // Fails on: loadsOtherFiles, which read send, __send__ and public_send only with a literal method name: a name held in a variable or built at run time loads the same file.
    `    m = "lo" + "ad"\n    send(m, "x.rb")`, `    Kernel.send(%w[lo ad].join, "x.rb")`, `    __send__(meth, f)`,
    // Fails on: the computed-name rule, which let a name that BEGINS with a literal through (`send("lo" + "ad", f)`); only one lone literal followed by a comma or a closing paren is a literal name.
    `    send("lo" + "ad", f)`, `    send('lo'+'ad', f)`, `    send("lo" "ad", f)`, `    send("daol".reverse, f)`, `    send("#{"lo"}ad", f)`, `    send(:"lo#{}ad", f)`,
    `    Kernel.public_send("lo".+("ad"), f)`, `    Kernel.__send__ "lo"+"ad", f`, `    Kernel.send :"lo#{}ad", f`,
    // Fails on: the same rule for method( and its kin: a method object of a computed name is called the same way.
    `    Kernel.method(m).call(f)`, `    Kernel.public_method(m)`, `    Kernel.method("lo" + "ad").call(f)`, `    singleton_class.instance_method("lo" + "ad").bind_call(Kernel, f)`,
    // Fails on: the to_proc rule, which knew a bare `:load.to_proc` only.
    `    :"load".to_proc.call(Kernel, f)`, `    "load".to_sym.to_proc.call(Kernel, f)`, `    [:load].map(&:to_proc)[0].call(Kernel, f)`, `    %i[load].map(&:to_proc)[0].call(Kernel, f)`,
    // Fails on: the brew --repo rule, which read the plain spelling only: quoting and a split string spell the same command.
    `    system "ruby $(brew --re""po)/x.rb"`, `    system "ruby $(brew\${IFS}--repo)/x.rb"`, `    system "ruby $(brew --re" + "po)/x.rb"`,
    // Fails on: the same function, which looked for a load only as a word: `:load.to_proc.call(Kernel, f)` calls Kernel.load (public), as the host's Ruby does.
    `    :load.to_proc.call(Kernel, "x.rb")`, `    :require.to_proc.call(Kernel, "x")`,
    // Fails on: the same function, which saw a tap path only by name: a subprocess string that asks brew for the repository reaches the tap through the shell.
    `    system "ruby $(brew --repo me/t)/lib/x.rb"`, `    system "sh", "-c", "ruby $(brew --repo me/t)/x.rb"`,
  ]) {
    test(`reads other files: ${line.trim()}`, async () => expect(await reads(`class Tool < Formula\n${line}\nend`)).toBe(true));
  }
  for (const line of [
    `    bin.install Dir["*"]`, `    bin.install Dir.glob("bin/*")`, `  homepage "https://tap.example.com"`, `    (buildpath/"x").write "y"`,
    `    bin.install "load"`, `    inreplace "lib/path.c", "a", "b"`, `    system "./configure", "--load"`, `    system bin/"jq", "eval"`,
    `  desc "a tap. helper"`, `    s = File.dirname(x)`, `    s = File.expand_path("../x", x)`, `    CoreTap.instance.x`,
    `    args.tap(&:freeze)`, `    x.tap do |y| y end`, `    x.tap { |y| y }`, `    a = { path: "x" }`, `  # load the tap.path helpers`, `  def caveats\n    <<~EOS\n      To load tool at login, run tap.path's script\n    EOS\n  end`,
    `    p x.send("to_s")`, `    p x.send(:to_s, 1)`, `    send :puts, "x"`, `    x.method(:name)`, `    p x.public_send(:size)`,
    `  desc "send the report"`, `    send_notification`, `    bin.install "send"`, `    p x.send(:to_s)`,
    `    Dir["*"].each { |f| p f.path }`, `    Dir["*"].each { |f| p f\n      .path }`, `    Dir["*"].each { |f| p f&.path }`, `  desc "send tap info"`, `    x.tap &:freeze`,
  ]) {
    test(`does not read other files: ${line.trim()}`, async () => expect(await reads(`class Tool < Formula\n${line}\nend`)).toBe(false));
  }
  test("a send, then many spaces and a colon, is read in linear time", async () => {
    // Fails on: the send readers' `\\s*\\(?\\s*` pair, which split the spaces n ways: 4.8 s at 64K spaces, minutes at a megabyte.
    const text = `class Tool < Formula\n  send${" ".repeat(65536)}:\nend`;
    const lap = lapTimer();
    loadsOtherFiles(text);
    expect(lap()).toBeLessThan(500);
  });
  test("an ordinary formula does not", async () => {
    expect(await reads(`class Tool < Formula\n  url "${PREBUILT}"\n  def install\n    bin.install "tool"\n  end\n  def post_install\n    (var/"tool").mkpath\n  end\nend`)).toBe(false);
  });
});

describe("rubyCode and loadsOtherFiles on it", () => {
  // Reads files without __dir__ or HOMEBREW_* (those are read on the raw text): only code reading sees it.
  const BODY = `system File.dirname(__FILE__) + "/../scripts/p.sh"`;
  test.each([
    ["a character literal quote", `c = ?"; ${BODY}`],
    ["a character literal single quote", `c = ?'; ${BODY}`],
    ["a $\" global", `c = $"; ${BODY}`],
    ["a quote in a regexp", `x =~ /"/ and ${BODY}`],
    ["a quote in %w", `w = %w(")\n    ${BODY}`],
    ["a # character literal", `c = ?#; ${BODY}`],
    ["a # in a regexp", `x =~ /#/ and ${BODY}`],
    ["a # in %r", `x =~ %r{#} and ${BODY}`],
    ["a # in %w", `w = %w(#); ${BODY}`],
    ["a string across lines", `x = "a\n"; ${BODY}`],
    ["a string with a backslash-newline", `x = "a\\\n"; ${BODY}`],
    ["an append of a string", `args = []\n    args<<"pre"\n    ${BODY}`],
    ["a shift by a constant", `n = 1 <<SHIFT\n    ${BODY}`],
    ["a tap held in a variable", `t = self.tap\n    system "#{t.path}/scripts/p.sh"`],
    [".path on the next line", `system self.tap\n      .path.to_s + "/scripts/p.sh"`],
  ])("code after %s is read", async (_, line) => {
    expect(await reads(`class Tool < Formula\n  def post_install\n    ${line}\n  end\nend`)).toBe(true);
  });
  test.each([
    ["an indented EOS inside a plain heredoc", `    x = <<EOS\n  EOS\n  load it\nEOS`],
    ["interpolation in a single-quoted heredoc", `    x = <<~'EOS'\n      #{__FILE__} require\n    EOS`],
    ["=begin/=end", `=begin\nrequire "x"\n=end`],
    ["a block's local named path", `    Dir["*"].each { |path| bin.install path/"x" }`],
  ])("no code in %s", async (_, line) => {
    expect(await reads(`class Tool < Formula\n  def install\n${line}\n  end\nend`)).toBe(false);
  });
  test("the data after __END__ is not code", async () => {
    expect(await reads(`class Tool < Formula\nend\n__END__\nrequire "x"\n`)).toBe(false);
  });
  test("blanks string contents, comments and heredoc bodies, keeps interpolation and the byte length", async () => {
    const text = `a "x#{__FILE__}é" 'z' # c\nb <<~EOS\n  q #{w}\nEOS\nc`;
    expect(await rubyCode(text, realRuby)).toEqual({ code: `a " #{__FILE__}  " ' '    \nb <<~EOS\n    #{w}\nEOS\nc` });
  });
  test("a Ruby that fails, times out, throws or answers short leaves the raw text, and says why: it fails closed", async () => {
    const text = `class Tool < Formula\n  desc "require x"\nend`;
    expect(await reads(text)).toBe(false);
    const fails: [Parameters<typeof rubyCode>[1], string][] = [
      [async () => ({ rc: 2, out: text }), "Ruby exit 2: Ripper cannot parse the formula"],
      [async () => ({ rc: 125, out: "" }), "Ruby exit 125: its answer is over the output bound"],
      [async () => ({ rc: 0, out: text, timedOut: true }), "Ruby timed out"],
      [async () => ({ rc: 0, out: "" }), "Ruby's answer is not the formula's length"],
      [async () => ({ rc: 127, out: "", why: "no runnable Ruby at /x" }), "no runnable Ruby at /x"],
      [async () => Promise.reject(new Error("spawn failed")), "Ruby could not run: spawn failed"],
      [undefined, "no Ruby"],
    ];
    for (const [ruby, why] of fails) {
      const c = await rubyCode(text, ruby);
      expect(c).toEqual({ why });
      expect(loadsOtherFiles(text, "code" in c ? c.code : undefined)).toBe(true);
    }
    expect(await rubyCode(`x = "unterminated`, realRuby)).toEqual({ why: "Ruby exit 2: Ripper cannot parse the formula" });
  });
  test("__dir__, HOMEBREW_LIBRARY, send(:\"load\") and method(:load) are read on the raw text, even where the code is blank", () => {
    for (const line of [`  s = '#{__dir__}'`, `  s = 'HOMEBREW_LIBRARY'`, `  send(:"load", f)`, `  method(:load).call(f)`]) {
      expect([line, loadsOtherFiles(line, " ".repeat(line.length))]).toEqual([line, true]);
    }
  });
});

describe("portableRuby", () => {
  const BIN = "/opt/brew/Library/Homebrew/vendor/portable-ruby/current/bin/ruby";
  const stub = (repo: { rc: number; out: string }) => {
    const calls: string[][] = [];
    const exec = async (argv: string[], o: { stdin?: string }) => {
      calls.push(argv);
      return argv[1] === "--repository" ? repo : { rc: 0, out: o.stdin ?? "" };
    };
    return { calls, exec };
  };
  test("runs brew's portable Ruby directly, gems off and Ruby settings unset; never brew ruby", async () => {
    const { calls, exec } = stub({ rc: 0, out: "/opt/brew\n" });
    const env = { PATH: "/bin", RUBYOPT: "-rx", RUBYLIB: "/l", GEM_HOME: "/g", GEM_PATH: "/p", BUNDLE_GEMFILE: "/G", RUBY_X: "keep" };
    const r = await portableRuby(exec, "/opt/brew/bin/brew", async (p) => p === BIN, env)("PROG", "text");
    expect(r).toEqual({ rc: 0, out: "text" });
    expect(calls).toEqual([
      ["/opt/brew/bin/brew", "--repository"],
      ["/usr/bin/env", "-u", "RUBYOPT", "-u", "RUBYLIB", "-u", "GEM_HOME", "-u", "GEM_PATH", "-u", "BUNDLE_GEMFILE", BIN, "--disable-gems", "-e", "PROG"],
    ]);
    expect(calls.some((a) => a[0] === "/opt/brew/bin/brew" && a[1] === "ruby")).toBe(false);
  });
  test("no Ruby there, or brew --repository failing, runs nothing more and says why", async () => {
    const a = stub({ rc: 0, out: "/opt/brew\n" });
    expect(await portableRuby(a.exec, "/opt/brew/bin/brew", async () => false, {})("PROG", "text")).toEqual({ rc: 127, out: "", why: `no runnable Ruby at ${BIN}` });
    expect(a.calls).toHaveLength(1);
    const b = stub({ rc: 1, out: "" });
    expect(await portableRuby(b.exec, "/opt/brew/bin/brew", async () => true, {})("PROG", "text")).toEqual({ rc: 127, out: "", why: "brew --repository failed (rc 1)" });
    expect(b.calls).toHaveLength(1);
  });
});

describe("dynamicPath and the sibling and doc files it lets in", () => {
  test.each([
    [`  eval File.read("#{__dir__}/common.rb")`, true],
    [`  Dir["#{__dir__}/*.rb"].each { |f| require f }`, true],
    [`  x = File.dirname(__FILE__)`, true],
    [`  system "ruby", "-e", "load %(#{path}/x.rb)"`, true],
    [`  CoreTap.instance`, false],
    [`  Dir["*"].each { |path| bin.install path }`, false],
    [`  f = ->(path = nil, *tap) { path }`, false],
    [`  path = 1; p path`, false],
    [`  f = ->(a = path) { a }`, true],
    [`  require_relative "helper"`, false],
  ])("%s → %p", async (line, want) => {
    const text = `class Tool < Formula\n${line}\nend`;
    expect(dynamicPath(text, await codeOf(text))).toBe(want);
  });
  test("a formula that finds files by its own location reaches every sibling formula and cask; one that does not, only those it names", async () => {
    const changed = ["Formula/tool.rb", "Formula/common.rb", "Casks/app.rb", "util/foo.go"];
    for (const line of [`  eval File.read("#{__dir__}/common.rb")`, `  Dir["#{__dir__}/*.rb"].each { |f| require f }`]) {
      const text = `class Tool < Formula\n${line}\nend`;
      expect(otherTapFiles(changed, "Formula/tool.rb", text, await codeOf(text))).toEqual(["Formula/common.rb", "Casks/app.rb", "util/foo.go"]);
    }
    const plain = `class Tool < Formula\n  CONF = File.read("x")\nend`;
    expect(otherTapFiles(changed, "Formula/tool.rb", plain, await codeOf(plain))).toEqual(["util/foo.go"]);
  });
  test("a doc counts when the formula lists files at its own location (a glob there reaches the doc without naming it), not when it only names a path", async () => {
    // Fails on: otherTapFiles, which counted a doc only by its file name: `path.parent.glob("*.md").each { |f| eval f.read }` reads README.md without it.
    const changed = ["README.md", "docs/usage.md", "LICENSE", ".github/ci.yml", "util/foo.go"];
    for (const line of [`  path.parent.glob("*.md").each { |f| eval f.read }`, `  Dir["#{__dir__}/../*.md"].each { |f| eval File.read(f) }`, `  tap.path.children.each { |f| load f }`]) {
      const text = `class Tool < Formula\n${line}\nend`;
      expect(otherTapFiles(changed, "Formula/tool.rb", text, await codeOf(text))).toEqual(changed);
    }
    // Controls: a location with no listing, or a listing with no location, still leaves a doc out.
    for (const line of [`  system tap.path/"scripts/post.sh"`, `  bin.install Dir["*"]`]) {
      const text = `class Tool < Formula\n${line}\nend`;
      expect(otherTapFiles(changed, "Formula/tool.rb", text, await codeOf(text))).not.toContain("README.md");
    }
  });
  test("a doc counts only when its file name is in the formula's text", async () => {
    const changed = ["README.md", "README", "LICENSE.txt", ".github/ci.yml", "docs/usage.md"];
    const text = `class Tool < Formula\n  def install\n    doc.install "usage.md"\n    x = File.dirname(buildpath)\n  end\nend`;
    expect(otherTapFiles(changed, "Formula/tool.rb", text, await codeOf(text))).toEqual(["docs/usage.md"]);
    expect(loadsOtherFiles(text, await codeOf(text))).toBe(false);
  });
});

describe("linkTarget", () => {
  test.each([
    ["cmd/brew-x", "../scripts/x.sh", "scripts/x.sh"],
    ["cmd", "tools", "tools"],
    ["cmd", "./tools/", "tools"],
    ["a/b/c", "../../d", "d"],
    ["cmd", ".", ""],
    ["cmd", "/usr/local/bin/x", undefined],
    ["cmd/x", "../../outside", undefined],
  ] as const)("%s -> %s is %p", (link, target, want) => expect(linkTarget(link, target)).toBe(want));
  test("a .. after a path that is itself a link cannot be told from text: the whole tap", () => {
    expect(linkTarget("cmd/x", "../lnk/../s/x.sh", (p) => p === "lnk")).toBe("");
    expect(linkTarget("cmd/x", "../lnk/../s/x.sh", () => false)).toBe("s/x.sh");
  });
});

describe("namesFile, otherTapFiles and namedTapFiles", () => {
  const text = `class Tool < Formula\n  require_relative "helper"\n  version "1.2"\n  def install\n    bin.install "tool"\n    (bin/"foo").write "x"\n    (etc/"x").mkpath\n  end\n  def post_install\n    load"scripts/post"\n    system "run.sh"\n  end\n  test do\n  end\nend`;
  test("a file named as a path (a quoted or /-led directory, or a quoted file name with an extension) is named", () => {
    expect(namesFile(text, "scripts/post.sh")).toBe(true);
    expect(namesFile(text, "tools/run.sh")).toBe(true);
    expect(namesFile(`${text}\n# x\nsystem "#{__dir__}/bin/up.sh"`, "bin/up.sh")).toBe(true);
    expect(namesFile(`system path/"../bin/up.sh"`, "bin/up.sh")).toBe(true);
  });
  test("a bare word, another case, or a keg directory (bin/\"foo\", etc/\"x\") is not", () => {
    for (const f of ["VERSION", "version", "script/test", "bin/install", "bin/foo", "etc/x", "util/foo.go", "rerun.sh", "Scripts/post.sh", "tool"]) expect([f, namesFile(text, f)]).toEqual([f, false]);
  });
  test("another formula counts only when a require or load line names it", () => {
    expect(namesFile(text, "Formula/helper.rb")).toBe(true);
    expect(namesFile(text, "Formula/helper2.rb")).toBe(false);
    expect(namesFile(`class Tool < Formula\n  depends_on "helper"\nend`, "Formula/helper.rb")).toBe(false);
  });
  test("other tap files leave out the formula itself, formula files it does not require and docs it does not name; non-.rb files in Formula/ stay", () => {
    const changed = ["Formula/tool.rb", "Formula/helper.rb", "Formula/other.rb", "Casks/app.rb", "Formula/helpers/post.sh", "README.md", "LICENSE", ".github/x.yml", "util/foo.go", ""];
    const others = otherTapFiles(changed, "Formula/tool.rb", text);
    expect(others).toEqual(["Formula/helper.rb", "Formula/helpers/post.sh", "util/foo.go"]);
    expect(namedTapFiles([...others, "scripts/post.sh", "docs/run.sh.md"], text)).toEqual(["Formula/helper.rb", "scripts/post.sh"]);
  });
});

describe("loadsOtherFiles: computed names the first reading let through", () => {
  const R = String.raw;
  const held = [
    // Fails on: the lone-literal rule when a NEWLINE ended the literal: a leading-dot line continues the expression (`send("daol"\n .reverse, f)`).
    "    send(\"daol\"\n      .reverse, f)", "    Kernel.send \"daol\"\n      .reverse, f", "    send(\"daol\" # c\n      .reverse, f)", "    send(:daol\n      .to_s.reverse, f)",
    "    Kernel.method(\"daol\"\n      .reverse).call(f)", "    send(\"daol\"\n      &.reverse, f)",
    // Fails on: the same rule for a literal with an escape: the lexer blanks string contents, so the backslash was never seen (`"lo\x61d"` is load).
    R`    send("lo\x61d", f)`, R`    send("\x6coad", f)`, R`    send("lo\141d", f)`, R`    Kernel.send "lo\u{61}d", f`, R`    __send__(:"\x6c\x6f\x61\x64", f)`,
    R`    public_send("lo\x61d", f)`, R`    Kernel.method("lo\x61d")`, R`    Kernel.public_method("lo\x61d")`, R`    singleton_class.instance_method("lo\x61d")`,
    R`    :"lo\x61d".to_proc.call(Kernel, f)`, R`    "lo\x61d".to_sym.to_proc.call(Kernel, f)`,
    // Fails on: ARG_START, which needed a space or a paren after the dispatch word: `send"lo"+"ad", f` is a call too, and the lookahead skipped `send:"..."`.
    `    send"lo"+"ad", f`, `    send'lo'+'ad', f`, `    Kernel.send"daol".reverse, f`, `    Kernel.send:"lo#{}ad", f`, `    Kernel.__send__"lo"+"ad", f`, `    Kernel.public_send"lo"+"ad", f`,
    R`    send"lo\x61d", f`,
    // Fails on: the brew rule, which read the plain spelling: quote pairs inside a word, a wide gap, a line continuation and the case of a case-insensitive file system.
    `    system "ruby $(br""ew --repo)/x.rb"`, `    system "ruby $(brew --r""epo)/x.rb"`, `    system "ruby $(brew --rep""o)/x.rb"`, `    system "ruby $(brew${" ".repeat(66)}--repo)/x.rb"`,
    `    system "ruby $(BREW --repo)/x.rb"`, `    system <<~EOS\n      ruby $(brew \\\n      --repo)/x.rb\n    EOS`,
  ];
  test.each(held)("reads other files: %s", async (line) => expect(await reads(`class Tool < Formula\n${line}\nend`)).toBe(true));
  test.each([`    p x.send("to_s")\n    p y.send(:size)`, `    p x.send("to_s") # note\n    p 1`, `    p x.method(:name)\n    p 2`])("control: %s", async (line) => {
    expect(await reads(`class Tool < Formula\n${line}\nend`)).toBe(false);
  });
  test("a load word, many spaces and no to_proc is read in linear time, in code and in a comment", async () => {
    // Fails on: the to_proc reader's `\\s*\\]?\\s*`, which split the spaces two ways: 3.8 s at 64K spaces, a minute at 256K.
    for (const text of [`class Tool < Formula\n  x = "load"${" ".repeat(65536)}\n  y = 1\nend`, `class Tool < Formula\n  # load${" ".repeat(65536)}x\nend`]) {
      const code = await codeOf(text);
      const lap = lapTimer();
      loadsOtherFiles(text, code);
      expect(lap()).toBeLessThan(500);
    }
  });
});
