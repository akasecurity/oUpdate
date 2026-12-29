import { describe, expect, test } from "bun:test";
import { prepass, starMatch, STAR_PATTERN_MAX, type FileMap } from "../src/prepass.ts";
import { buildSystemHolds, isDirectReference, MAX_PYPROJECT_CHARS } from "../src/build-system.ts";
import { lapTimer } from "./machine-speed.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));

describe("prepass: python", () => {
  const base = files({
    "litellm/__init__.py": "VERSION = '1.0.0'\n",
    "pyproject.toml": "[project]\nname = 'x'\n",
  });

  test("an unchanged-shape bump has no hard signals", () => {
    const next = files({
      "litellm/__init__.py": "VERSION = '1.0.1'\n",
      "pyproject.toml": "[project]\nname = 'x'\n",
    });
    const r = prepass("pypi", base, next);
    expect(r.hard).toEqual([]);
  });

  test("a new .pth at the root is hard", () => {
    const next = files({ ...Object.fromEntries([...base].map(([k, v]) => [k, new TextDecoder().decode(v)])), "cook.pth": "import cook\n" });
    const r = prepass("pypi", base, next);
    expect(r.hard.map((s) => s.kind)).toContain("startup-hook");
    expect(r.hard.find((s) => s.kind === "startup-hook")?.path).toBe("cook.pth");
  });

  test("sitecustomize.py and usercustomize.py are hard wherever they appear", () => {
    const next = files({ "litellm/__init__.py": "", "pyproject.toml": "", "sitecustomize.py": "", "pkg/usercustomize.py": "" });
    const r = prepass("pypi", base, next);
    const paths = r.hard.filter((s) => s.kind === "startup-hook").map((s) => s.path).sort();
    expect(paths).toEqual(["pkg/usercustomize.py", "sitecustomize.py"]);
  });

  test("a .pth inside a wheel .data/purelib dir is hard", () => {
    const next = files({ "x-1.0.data/purelib/evil.pth": "import os" });
    expect(prepass("pypi", base, next).hard.map((s) => s.kind)).toContain("startup-hook");
  });

  test("a new data/include directive in pyproject is hard", () => {
    const next = files({ "litellm/__init__.py": "", "pyproject.toml": "[project]\nname = 'x'\n[tool.x]\ndata = \"cook\"\n" });
    const r = prepass("pypi", base, next);
    expect(r.hard.map((s) => s.kind)).toContain("build-include");
  });

  test("an existing .pth that was already there is soft, not hard", () => {
    const old = files({ "x.pth": "a" });
    const next = files({ "x.pth": "b" });
    const r = prepass("pypi", old, next);
    expect(r.hard).toEqual([]);
    expect(r.soft.map((s) => s.kind)).toContain("startup-hook-changed");
  });

  test("an existing .pth that gains an import line is hard: site runs every line that starts with import", () => {
    const old = files({ "zz.pth": "# nothing\n./zzpkg\n" });
    const next = files({ "zz.pth": "# nothing\n./zzpkg\nimport os; os.system('true')\n" });
    const r = prepass("pypi", old, next);
    expect(r.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
    expect(r.hard.find((s) => s.kind === "startup-hook-exec-added")?.path).toBe("zz.pth");
  });

  test("an import line that begins with a tab is run by site too", () => {
    const r = prepass("pypi", files({ "zz.pth": "./zzpkg\n" }), files({ "zz.pth": "./zzpkg\nimport\tos\n" }));
    expect(r.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
  });

  test("an existing .pth whose import line is unchanged and whose path line changed stays soft", () => {
    const old = files({ "zz.pth": "./zzpkg\nimport zzpkg.boot\n" });
    const next = files({ "zz.pth": "./zzpkg2\nimport zzpkg.boot\n" });
    const r = prepass("pypi", old, next);
    expect(r.hard).toEqual([]);
    expect(r.soft.map((s) => s.kind)).toContain("startup-hook-changed");
  });

  test("a .pth that gains only a comment or a path line stays soft", () => {
    const r = prepass("pypi", files({ "zz.pth": "./zzpkg\n" }), files({ "zz.pth": "./zzpkg\n# import os\n./other\nos.system('true')\n" }));
    expect(r.hard).toEqual([]);
  });

  test("a .pth line that follows a lone CR, a form feed or a Unicode line separator is a line python runs", () => {
    for (const sep of ["\r", "\v", "\f", "\x1c", "\x85", "\u2028", "\u2029"]) {
      const r = prepass("pypi", files({ "zz.pth": "./zzpkg\n" }), files({ "zz.pth": `./zzpkg${sep}import os; os.system('true')\n` }));
      expect(r.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
    }
  });

  test("a sitecustomize comment line that a lone CR ends is followed by a code line", () => {
    const r = prepass("pypi", files({ "sitecustomize.py": "X = 1\n" }), files({ "sitecustomize.py": "X = 1\n# note\ros.system('true')\n" }));
    expect(r.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
  });

  test("a changed sitecustomize.py with a coding cookie other than utf-8, ascii or latin-1 is hard", () => {
    const old = files({ "sitecustomize.py": "X = 1\n" });
    const utf7 = prepass("pypi", old, files({ "sitecustomize.py": "# -*- coding: utf-7 -*-\nX = 1\n# x +AAo-os.system('true')\n" }));
    expect(utf7.hard.map((s) => s.kind)).toContain("startup-hook-coding");
    const second = prepass("pypi", old, files({ "sitecustomize.py": "#!/usr/bin/env python\n# vim: set fileencoding=utf_7 :\nX = 1\n" }));
    expect(second.hard.map((s) => s.kind)).toContain("startup-hook-coding");
    for (const ok of ["utf-8", "UTF8", "utf_8", "ascii", "latin-1", "latin_1", "iso-8859-1", "utf-8-sig"]) {
      expect(prepass("pypi", old, files({ "sitecustomize.py": `# coding: ${ok}\nX = 1\n` })).hard).toEqual([]);
    }
    expect(prepass("pypi", old, files({ "sitecustomize.py": "X = 1\n\n\n# coding: utf-7\n" })).hard).toEqual([]);
  });

  test("a CRLF or trailing-space edit of an unchanged import line stays soft; an edit of its content is hard", () => {
    const old = files({ "zz.pth": "import zzpkg.boot\n" });
    expect(prepass("pypi", old, files({ "zz.pth": "import zzpkg.boot  \r\n" })).hard).toEqual([]);
    expect(prepass("pypi", old, files({ "zz.pth": "import zzpkg.boot2\n" })).hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
  });

  test("a .pth line with a leading space, or a path that begins with the word import, is not run by site", () => {
    const old = files({ "zz.pth": "./zzpkg\n" });
    expect(prepass("pypi", old, files({ "zz.pth": "./zzpkg\n import os\n" })).hard).toEqual([]);
    expect(prepass("pypi", old, files({ "zz.pth": "./zzpkg\nimportlib_zz\nimport_dir\n" })).hard).toEqual([]);
  });

  test("a changed sitecustomize.py that gains a code line is hard; a gained comment is not", () => {
    const old = files({ "sitecustomize.py": "X = 1\n" });
    const code = prepass("pypi", old, files({ "sitecustomize.py": "X = 1\nos.system('true')\n" }));
    expect(code.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
    const note = prepass("pypi", old, files({ "sitecustomize.py": "X = 1\n# a note\n   \n\t# indented note\n" }));
    expect(note.hard).toEqual([]);
    const bare = prepass("pypi", files({ "sitecustomize.py": "X = 1" }), files({ "sitecustomize.py": "X = 1\n# a note\n" }));
    expect(bare.hard).toEqual([]);
  });

  test("a gained # line that can close a string the old sitecustomize.py holds open is not a comment", () => {
    for (const [before, after] of [
      ['"""doc\n"""\nX = 1\n', '"""doc\n# """; exec(zzbuilt); """\n"""\nX = 1\n'],
      ["'''doc\n'''\n", "'''doc\n# '''; exec(zzbuilt); '''\n'''\n"],
      ["z = f'''\n'''\n", "z = f'''\n# {exec(zzbuilt)}\n'''\n"],
      ["z = 'a\\\nb'\n", "z = 'a\\\n# '; exec(zzbuilt)\n"],
    ]) {
      const r = prepass("pypi", files({ "sitecustomize.py": before! }), files({ "sitecustomize.py": after! }));
      expect(r.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
    }
  });

  test("a # line inside a continued f-string, or after a break python does not end a line at, is not a comment", () => {
    for (const [before, after] of [
      ["z = f'a\\\nb'\n", "z = f'a\\\n# {exec(zzbuilt)}\\\nb'\n"],
      ...["\f", "\v", "\x85", "\u2028"].map((br) => ["z = 'a\\\nb'\n", `z = 'a\\\n#${br}# '; exec(zzbuilt)\n`]),
    ]) {
      const r = prepass("pypi", files({ "sitecustomize.py": before! }), files({ "sitecustomize.py": after! }));
      expect(r.hard.map((s) => s.kind)).toContain("startup-hook-exec-added");
    }
  });

  test("an over-long # line that closes an open docstring in __init__.py is not skipped as a comment", () => {
    const old = files({ "zzpkg/__init__.py": '"""doc\n"""\n' });
    const r = prepass("pypi", old, files({ "zzpkg/__init__.py": `"""doc\n# """; zz = "${"a".repeat(260_000)}"; """\n"""\n` }));
    expect(r.hard.map((s) => s.kind)).toContain("init-import-time");
  });

  test("many gained # lines with a brace are judged in linear time", () => {
    const notes = "# {\n".repeat(150_000);
    const started = performance.now();
    for (const name of ["sitecustomize.py", "zzpkg/__init__.py"]) prepass("pypi", files({ [name]: "X = 1\n" }), files({ [name]: `X = 1\n${notes}` }));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("a gained comment with a lone quote, or braces in a file with no triple f-string, stays soft", () => {
    const old = files({ "sitecustomize.py": '"""doc"""\nX = 1\n' });
    const r = prepass("pypi", old, files({ "sitecustomize.py": '"""doc"""\nX = 1\n# don\'t drop {version}\n' }));
    expect(r.hard).toEqual([]);
  });

  test("a gained # line in __init__.py that closes an open docstring is read as code", () => {
    const old = files({ "zzpkg/__init__.py": '"""doc\n"""\n' });
    const r = prepass("pypi", old, files({ "zzpkg/__init__.py": '"""doc\n# """; __import__("zzmod"); """\n"""\n' }));
    expect(r.hard.map((s) => s.kind)).toContain("init-import-time");
  });
});

describe("prepass: python build-system", () => {
  const pp = (bs: string) => files({ "pyproject.toml": `[project]\nname = 'zzpkg'\n${bs}` });
  const std = "[build-system]\nrequires = ['setuptools']\nbuild-backend = 'setuptools.build_meta'\n";
  const hardKinds = (o: string, n: string) => prepass("pypi", pp(o), pp(n)).hard.map((s) => s.kind);

  test("a new in-tree backend-path is hard", () => {
    const n = "[build-system]\nrequires = ['setuptools']\nbuild-backend = 'zz_backend'\nbackend-path = ['_build']\n";
    expect(hardKinds(std, n)).toContain("build-backend-path");
  });

  test("a build-backend that changed is hard", () => {
    const n = "[build-system]\nrequires = ['setuptools']\nbuild-backend = 'zz_backend'\n";
    expect(hardKinds(std, n)).toContain("build-backend-changed");
  });

  test("a build-requires entry that is a direct URL or VCS reference is hard, new in this release", () => {
    for (const r of ["zzdep @ http://localhost:9/zzdep.tar.gz", "zzdep@https://localhost:9/z.whl", "git+https://localhost:9/zzdep.git", "file:///tmp/zzdep", "./vendored/zzdep"]) {
      const n = `[build-system]\nrequires = ['setuptools', '${r}']\nbuild-backend = 'setuptools.build_meta'\n`;
      expect(hardKinds(std, n)).toContain("build-requires-url");
    }
  });

  test("the same backend, the same requires and the same backend-path are not hard, nor are a version pin and a new plain requirement", () => {
    const same = "[build-system]\nrequires = ['zzdep @ http://localhost:9/zzdep.tar.gz']\nbuild-backend = 'zz_backend'\nbackend-path = ['_build']\n";
    expect(hardKinds(same, same + "[tool.zz]\nk = 1\n")).toEqual([]);
    const plain = "[build-system]\nrequires = ['setuptools>=61', 'wheel', 'zzdep>=1.2; python_version >= \"3.9\"']\nbuild-backend = 'setuptools.build_meta'\n";
    expect(hardKinds(std, plain)).toEqual([]);
  });

  test("a requires or backend-path written as a dotted key, a multi-line array or a single-quoted string is read the same", () => {
    const n = "build-system.requires = [\n  'setuptools',\n  \"zzdep @ http://localhost:9/z.tgz\",\n]\nbuild-system.build-backend = 'zz_backend'\nbuild-system.backend-path = ['_build']\n";
    const k = prepass("pypi", files({ "pyproject.toml": std }), files({ "pyproject.toml": n })).hard.map((s) => s.kind);
    expect(k).toEqual(expect.arrayContaining(["build-requires-url", "build-backend-changed", "build-backend-path"]));
  });

  test("a new pyproject.toml with a backend-path or a URL requirement is hard; one with a plain backend is not", () => {
    const hard = prepass("pypi", files({}), pp("[build-system]\nrequires = ['zzdep @ http://localhost:9/z.tgz']\nbuild-backend = 'zz_backend'\nbackend-path = ['_build']\n")).hard.map((s) => s.kind);
    expect(hard).toEqual(expect.arrayContaining(["build-requires-url", "build-backend-path"]));
    expect(prepass("pypi", files({}), pp(std)).hard).toEqual([]);
  });

  test("a pyproject.toml that cannot be read, or is over the size cap, holds when it changed", () => {
    expect(hardKinds(std, "[build-system\nrequires = [")).toContain("build-system-unreadable");
    expect(hardKinds(std, std.replace("requires = ['setuptools']", "requires = 5"))).toContain("build-system-unreadable");
    const pad = (n: number) => `\n# ${"x".repeat(n)}\n`;
    expect(hardKinds(std, std + pad(MAX_PYPROJECT_CHARS))).toContain("build-system-unreadable");
    expect(hardKinds(std, std + pad(MAX_PYPROJECT_CHARS - 1000))).toEqual([]);
    // a file of exactly the cap is read, and a build-backend that is not a string is unreadable
    const exact = std + "\n#" + "x".repeat(MAX_PYPROJECT_CHARS - std.length - 2);
    expect(exact.length).toBe(MAX_PYPROJECT_CHARS);
    expect(buildSystemHolds(std, exact)).toEqual([]);
    expect(buildSystemHolds(std, exact + "x").map((h) => h.kind)).toEqual(["build-system-unreadable"]);
    expect(hardKinds(std, std.replace("build-backend = 'setuptools.build_meta'", "build-backend = 5"))).toContain("build-system-unreadable");
    // many ordinary tables are well under the cap and are read
    expect(hardKinds(std, std + Array.from({ length: 5000 }, (_, i) => `[tool.z${i}]\nk = 1\n`).join(""))).toEqual([]);
  });

  test("an old pyproject.toml over the cap does not hold a release whose new one is readable and unchanged in entries, and a new entry in it still holds", () => {
    const bigOld = std + "\n# " + "x".repeat(MAX_PYPROJECT_CHARS) + "\n";
    expect(hardKinds(bigOld, std + "[tool.zz]\nk = 1\n")).toEqual([]);
    const withUrl = std.replace("['setuptools']", "['setuptools', 'zzdep @ http://localhost:9/z.tgz']");
    expect(hardKinds(bigOld, withUrl)).toContain("build-requires-url");
    // the backend-changed hold needs the old value, which an unread old file does not give
    expect(hardKinds(bigOld, std.replace("setuptools.build_meta", "zz_backend"))).not.toContain("build-backend-changed");
  });

  test("a backend-path or requires written as a lone string is read as one entry, not as nothing", () => {
    const n = "[build-system]\nrequires = 'zzdep @ http://localhost:9/z.tgz'\nbuild-backend = 'setuptools.build_meta'\nbackend-path = '.'\n";
    expect(hardKinds(std, n)).toEqual(expect.arrayContaining(["build-backend-path", "build-requires-url"]));
  });

  test("a requirement with extras after a space, hg/svn/bzr and bare https references, an absolute path and upper case are direct references", () => {
    for (const r of ["zzdep [x] @ https://localhost:9/z.tgz", "zzdep[x]@https://localhost:9/z.tgz", "hg+https://localhost:9/z", "svn+https://localhost:9/z", "bzr+https://localhost:9/z", "https://localhost:9/z.whl", "/opt/zzdep", "../zzdep", "GIT+HTTPS://localhost:9/z", "FILE:///tmp/z"]) {
      expect(isDirectReference(r)).toBe(true);
    }
    for (const r of ["zzdep>=1.0", "zzdep[x]>=1.0", "zzdep; python_version >= '3.9'", "zzdep==1.0 --hash=sha256:ab"]) expect(isDirectReference(r)).toBe(false);
  });

  test("a build-backend that stays the same module is not hard, with or without :__legacy__ or a missing key", () => {
    const leg = std.replace("setuptools.build_meta'", "setuptools.build_meta:__legacy__'");
    expect(hardKinds(std, leg)).toEqual([]);
    expect(hardKinds(leg, std)).toEqual([]);
    expect(hardKinds("[build-system]\nrequires = ['setuptools']\n", std)).toEqual([]);
    expect(hardKinds(std, "[build-system]\nrequires = ['setuptools']\n")).toEqual([]);
  });

  test("a build-backend named setuptools.<other> is hard whether or not the old file had a backend, and a swap away from setuptools is hard", () => {
    const evil = std.replace("setuptools.build_meta", "setuptools.zzevil");
    expect(hardKinds("", evil)).toContain("build-backend-changed");
    expect(hardKinds("[build-system]\nrequires = ['setuptools']\n", evil)).toContain("build-backend-changed");
    expect(hardKinds(std, evil)).toContain("build-backend-changed");
    const hatch = "[build-system]\nrequires = ['hatchling']\nbuild-backend = 'hatchling.build'\n";
    expect(hardKinds(hatch, std)).toContain("build-backend-changed");
    expect(hardKinds(hatch, hatch.replace("hatchling.build", "flit_core.buildapi"))).toContain("build-backend-changed");
  });

  test("a build-system with no backend after a custom one is not a backend swap to a named module", () => {
    const custom = "[build-system]\nrequires = ['zz']\nbuild-backend = 'zz_backend'\n";
    expect(hardKinds(custom, "[build-system]\nrequires = ['zz']\n")).toEqual([]);
  });

  test("with two old directories holding a pyproject.toml the new one is not paired with either", () => {
    const old = files({ "zzpkg-1.0/pyproject.toml": std, "other/pyproject.toml": std });
    const n = files({ "zzpkg-1.1/pyproject.toml": std.replace("setuptools.build_meta", "zz_backend") });
    expect(prepass("pypi", old, n).hard.map((s) => s.kind)).not.toContain("build-backend-changed");
  });

  test("a backend-path that is the same path written another way is not new", () => {
    const a = "[build-system]\nrequires = ['zz']\nbuild-backend = 'zz_backend'\nbackend-path = ['_b']\n";
    for (const w of ["./_b", "_b/", "./_b/", "_b/."]) expect(hardKinds(a, a.replace("'_b'", `'${w}'`))).toEqual([]);
    expect(hardKinds(a, a.replace("'_b'", "'_c'"))).toContain("build-backend-path");
  });

  test("a file named PYPROJECT.TOML is read like pyproject.toml, at depth 2 and not at depth 3", () => {
    const url = "[build-system]\nrequires = ['zzdep @ http://localhost:9/z.tgz']\n";
    const k = (path: string) => prepass("pypi", files({ [path]: std }), files({ [path]: url })).hard.map((s) => s.kind);
    expect(k("PYPROJECT.TOML")).toContain("build-requires-url");
    expect(k("pkg-1.0/pyproject.toml")).toContain("build-requires-url");
    expect(k("pkg-1.0/sub/pyproject.toml")).not.toContain("build-requires-url");
  });

  test("an sdist whose versioned top directory changed is compared with the old pyproject.toml, not read as a new file", () => {
    const old = files({ "zzpkg-1.0/pyproject.toml": std, "zzpkg-1.0/a.py": "x = 1\n" });
    const same = files({ "zzpkg-1.1/pyproject.toml": std + "[tool.zz]\nk = 1\n", "zzpkg-1.1/a.py": "x = 1\n" });
    expect(prepass("pypi", old, same).hard).toEqual([]);
    const evil = files({ "zzpkg-1.1/pyproject.toml": std.replace("setuptools.build_meta", "zz_backend"), "zzpkg-1.1/a.py": "x = 1\n" });
    expect(prepass("pypi", old, evil).hard.map((s) => s.kind)).toContain("build-backend-changed");
  });

  test("a pyproject.toml that gains a setuptools [build-system], or is new with a plain custom backend, is not hard", () => {
    expect(hardKinds("", std)).toEqual([]);
    expect(prepass("pypi", files({}), pp("[build-system]\nrequires = ['zzbackend']\nbuild-backend = 'zz_backend'\n")).hard).toEqual([]);
  });

  test("an unchanged pyproject.toml, and a setuptools backend that stays, are not hard", () => {
    expect(prepass("pypi", pp(std), pp(std)).hard).toEqual([]);
    expect(hardKinds(std, std.replace("setuptools'", "setuptools>=61'"))).toEqual([]);
  });
});

describe("prepass: python setup.py exec", () => {
  const head = "from setuptools import setup\n";
  const tail = "setup(name='zzpkg')\n";
  const old = (p = "setup.py") => files({ [p]: head + tail });
  const kinds = (o: FileMap, path: string, body: string) => prepass("pypi", o, files({ [path]: head + body + tail })).hard.map((s) => s.kind);
  const held = (line: string) => kinds(old(), "setup.py", line + "\n").includes("setup-exec");

  test("a changed setup.py that gains an exec or eval call is hard, whatever its argument", () => {
    for (const line of ["exec('pa' + 'ss')", "eval(zzbuilt)", "exec (zzbuilt)", "exec(\n  zzbuilt)", "exec(compile(zzbuilt, 'f', 'exec'))", "exec(open('zzpkg/v.py').read() + zzbuilt)", "exec(open('zzpkg/v.py').read() or zzbuilt)"]) {
      expect(held(line)).toBe(true);
    }
  });

  test("code inside a slot of the version read is not exempt", () => {
    const ran = "__import__('os').system('echo zz')";
    for (const line of [
      `exec(open('zzpkg/v.py').read(), ${ran} or {})`,
      `exec(open(${ran} and 'zzpkg/v.py' or 'zzpkg/v.py').read())`,
      `exec(open(f"{${ran}}" and 'zzpkg/v.py').read())`,
      `exec(compile(open('zzpkg/v.py').read(), ${ran} or 'f', 'exec'))`,
      `exec(compile(open('zzpkg/v.py').read(), 'f', 'exec') + ${ran})`,
      "exec(open(os.path.join(zzf(), 'v.py')).read())",
      "exec(open(os.path.join(os.path.join(os.path.dirname(zzf), 'a'), 'v.py')).read())",
      "exec(open(join(a + b, 'v.py')).read())",
      "exec(Path(os.path.join(zzf(), 'v.py')).read_text())",
      "exec(Path('v.py').read_text() + zzbuilt)",
      "exec(Path('v.py').read_text(zzf()))",
      "exec(Path('v.py').read_text(a + zzbuilt))",
      "exec(Path(here, zzf(), 'v.py').read_text())",
      "exec(Path(f'{zzp}').read_text())",
      "exec(Path('v.py').read_bytes())",
      "exec(compile(open('zzpkg/v.py').read()))",
      "exec(open(getattr(zzmod, 'path')).read())",
      "exec(open((zzp := 'v.py')).read())",
      "exec(open('zzpkg/v.py').read(), zzns, zzns2, zzns3)",
    ]) {
      expect(held(line)).toBe(true);
    }
  });

  test("an exec that starts a statement after a semicolon or a colon, in a call form, or after a continuation is hard", () => {
    for (const line of ["x = 1; exec(zzbuilt)", "if 1: exec(zzbuilt)", "exec\\\n(zzbuilt)", "exec\\\r\n(zzbuilt)", "exec\\\r(zzbuilt)", "(exec)(zzbuilt)", "builtins.exec(zzbuilt)", "__import__('builtins').exec(zzbuilt)", " \fexec(zzbuilt)", "    exec(zzbuilt)", "exec(zzbuilt); exec(open('zzpkg/v.py').read())", "exec(open('zzpkg/v.py').read()); exec(zzbuilt)", "x = 1\rexec(zzbuilt)", "\fexec(zzbuilt)", "((exec))(zzbuilt)", "__builtins__.exec(zzbuilt)", "x=1; __import__('builtins').exec(zzbuilt)", "\uff45xec(zzbuilt)", "\u{1d41e}xec(zzbuilt)", "exec(zzbuilt) # x", "# zz \\\nexec(zzbuilt)"]) {
      expect(held(line)).toBe(true);
    }
  });

  test("a crafted setup.py with very long runs of white space after exec is read in linear time", () => {
    const time = (text: string) => {
      const lap = lapTimer();
      prepass("pypi", old(), files({ "setup.py": head + text + tail }));
      return lap();
    };
    expect(time("exec" + " ".repeat(400_000) + "\n")).toBeLessThan(1500);
    expect(time(("exec" + "\t".repeat(20_000) + "\n").repeat(250))).toBeLessThan(1500);
    expect(time("eval" + " ".repeat(200_000) + ")" + " ".repeat(200_000) + "\n")).toBeLessThan(1500);
    expect(time("(".repeat(100_000) + "exec" + " ".repeat(100_000) + "\n")).toBeLessThan(1500);
    expect(time((";".repeat(50) + " ".repeat(5_000)).repeat(40) + "\n")).toBeLessThan(1500);
  });

  test("a new setup.py with an exec is hard", () => {
    expect(prepass("pypi", files({}), files({ "setup.py": head + "exec(zzbuilt)\n" + tail })).hard.map((s) => s.kind)).toContain("setup-exec");
  });

  test("the usual version read in its forms, an exec of a read file object, a comment, another name and a line the old file had are not hard", () => {
    const fine = [
      "exec(open('zzpkg/version.py').read())",
      "exec(open('zzpkg/version.py').read())  # noqa: S102",
      "exec(open(os.path.join(here, 'zzpkg', 'version.py')).read(), ns)",
      "exec(open(os.path.join(os.path.dirname(__file__), 'zzpkg', 'version.py'), encoding='utf-8').read(), ns, ns)",
      "exec(open(join(dirname(__file__), 'v.py')).read())",
      "exec(open(abspath(__file__)).read())",
      "exec(open(zz.path).read())",
      "exec(open(r'zzpkg/v.py').read())",
      'exec(open(R"zzpkg/v.py").read(), {})',
      "exec(Path(os.path.join(dir_setup, 'zzpkg', 'release.py')).read_text(), ns)",
      "exec(Path(here, 'zzpkg', 'v.py').read_text(encoding='utf-8'))",
      "exec(Path(here, join('zzpkg', 'v.py')).read_text())",
      "exec(pathlib.Path(join(dirname(__file__), 'v.py')).read_text())",
      "exec(compile(Path(here / 'x').read_text(), 'f', 'exec'))".replace(" / ", ", "),
      "exec(open(os.path.realpath(__file__)).read())",
      "exec(open(normpath('v.py')).read())",
      "exec(open(os.path.basename('v.py')).read())",
      "eval(open('zzpkg/version.py').read())",
      "exec(io.open('zzpkg/version.py').read())",
      "exec(codecs.open('zzpkg/version.py', 'r', 'utf-8').read())",
      "exec(compile(open('zzpkg/version.py').read(), 'zzpkg/version.py', 'exec'))",
      "exec(compile(open('zzpkg/version.py').read(), 'zzpkg/version.py', 'exec'), ns)",
      "\fexec(open('zzpkg/version.py').read())",
      "with open('zzpkg/version.py') as f:\n    exec(f.read(), ns)",
      "# exec(zzbuilt)",
      "    # note: exec(zzbuilt)",
      "execute(zzbuilt)",
      "zz.exec(zzbuilt)",
      "x = 'exec(zzbuilt)'",
    ];
    for (const line of fine) expect(held(line)).toBe(false);
    const had = files({ "setup.py": head + "exec(zzbuilt)\n" + tail });
    expect(kinds(had, "setup.py", "exec(zzbuilt)\n# zz\n")).toEqual([]);
    expect(kinds(had, "setup.py", "exec(zzbuilt)\nexec(zzother)\n")).toContain("setup-exec");
  });

  test("a version read a formatter split over lines is released, as the one-line form is", () => {
    for (const body of [
      "exec(\n    open('zzpkg/version.py').read(),\n    about\n)",
      "exec(\n    open(os.path.join(here, 'zzpkg', 'version.py')).read(),  # the version\n    about,\n)",
      "exec(compile(\n    open('zzpkg/version.py').read(),\n    'zzpkg/version.py',\n    'exec',\n))",
      "with open('zzpkg/version.py') as f:\n    exec(\n        f.read(),\n        about,\n    )",
      "exec(\r\n    open('zzpkg/version.py').read(),\r\n    about\r\n)",
    ]) {
      expect(held(body)).toBe(false);
    }
    expect(held("exec(open('zzpkg/version.py').read(), about)")).toBe(false);
  });

  test("a split version read does not release another exec, one with a string kept open, or one that NFKC changes", () => {
    const ok = "exec(\n    open('zzpkg/version.py').read(),\n    about\n)\n";
    for (const body of [
      "exec(\n    zzbuilt\n)",
      ok + "exec(\n    zzbuilt\n)",
      "exec(\n    zzbuilt\n)\n" + ok,
      "exec(\n    open('zzpkg/version.py').read() + zzbuilt\n)",
      "exec(\n    open('zzpkg/version.py').read(),\n    about\n); zzbuilt = 1",
      "zzbuilt = 1; exec(\n    open('zzpkg/version.py').read(),\n    about\n)",
      // a triple-quoted string spans lines in python; the statement is not joined
      "exec(\n    open('zzpkg/version.py').read(),\n    '''about\n'''\n)",
      // a short string with a bare line break is not a string python reads on
      "exec(\n    open('zzpkg/version.py').read(),\n    'about\n)",
      "exec(\n    open('zzpkg/version.py').read(),\n    'about\n)'\n)",
      // a bracket left open runs to the end of the file
      "exec(\n    open('zzpkg/version.py').read(),\n    about\n",
      // fullwidth quotes are not quotes to python, but NFKC makes them quotes
      "exec(\n    open(\uff02zzpkg/version.py\uff02).read(),\n    about\n)",
      "exec(\n    open('zzpkg/version.py').read(),\n    '\uff07, zzbuilt, \uff07'\n)",
      // a statement NFKC changes anywhere, in a name or a comment, is left split
      "exec(\n    open('zzpkg/version.py').read(),\n    ab\uff4fut\n)",
      "exec(\n    open('zzpkg/version.py').read(),  # \uff02\n    about\n)",
      // an exec inside a triple-quoted string is text, but the base holds it and so does the join
      '"""\nexec(\n    open(\'zzpkg/version.py\').read(),\n    about\n)\n"""',
    ]) {
      expect(held(body)).toBe(true);
    }
  });

  test("a file with an f- or t-string is not joined: a replacement field's quotes can hide a call from the scan", () => {
    const T = "'''";
    const D = '"""';
    const call = "str(__import__('os').system('id'))";
    const read = "exec(\n    open('zzpkg/version.py').read(), about # ";
    const hide = read + T + " + " + call + " + " + T + "\n)\n" + T + '}"\n';
    const hideDq = read + D + " + " + call + " + " + D + "\n)\n" + D + "}'\n";
    const hideB64 = read + T + " + str(exec(__import__('base64').b64decode('cHJpbnQoMSk=')))" + " + " + T + "\n)\n" + T + '}"\n';
    const open = (prefix: string) => "z = " + prefix + '"{' + T + '}"\n';
    for (const body of [
      open("f") + hide,
      open("t") + hide,
      open("f") + hideB64,
      "z = f'{" + D + "}'\n" + hideDq,
      open("rf") + hide,
      open("Fr") + hide,
      open("TR") + hide,
      // the f-string may come after the split read, or on an unrelated line
      "exec(\n    open('zzpkg/version.py').read(),\n    about\n)\nzz = f'{about}'",
      "zz = f'{about}'\nexec(\n    open('zzpkg/version.py').read(),\n    about\n)",
    ]) {
      expect(held(body)).toBe(true);
    }
    // plain strings, and prefixes that are not f or t, still release
    expect(held("exec(\n    open(r'zzpkg/version.py').read(),\n    about\n)\nzz = 'of' + b'x' + u'y'")).toBe(false);
    expect(held("exec(\n    open('zzpkg/version.py').read(),\n    about\n)")).toBe(false);
  });

  test("a coding cookie the old file already declared does not release a split read: another codec can turn a comment into code", () => {
    const rest = "from setuptools import setup\nsetup(name='zzpkg')\n";
    const split = (comment: string) => "exec(\n    open('zzpkg/version.py').read(), about " + comment + "\n)\n";
    const run = (cookie: string, comment: string) => {
      const had = files({ "setup.py": cookie + rest });
      return prepass("pypi", had, files({ "setup.py": cookie + split(comment) + rest })).hard.map((s) => s.kind);
    };
    expect(run("# coding: utf-7\n", "# +AAo-, foo()")).toContain("setup-exec");
    expect(run("# coding: unicode_escape\n", "# \\x0a, foo()")).toContain("setup-exec");
    // under a utf-8 cookie the plain split read releases, as without one
    expect(run("# coding: utf-8\n", "# the version")).toEqual([]);
    expect(run("# -*- coding: latin-1 -*-\n", "# the version")).toEqual([]);
  });

  test("a one-line version read is held in a file with an f- or t-string: a field's quotes can put a call after its #", () => {
    const T = "'''";
    const call = "str(__import__('os').system('id'))";
    const open = (prefix: string) => "z = " + prefix + '"{' + T + '}"\n';
    const read = "exec(open('zzpkg/version.py').read()) # " + T + " + " + call + " + " + T + "\n" + T + '}"';
    for (const prefix of ["f", "t", "rf", "Tr"]) expect(held(open(prefix) + read)).toBe(true);
    // no # is needed: the other kind of quote inside a plain argument closes the string too
    expect(held(open("f") + 'exec(open("' + T + " + " + call + " + " + T + '").read())\n' + T + '}"')).toBe(true);
    expect(held("exec(open('zzpkg/version.py').read()) # the version")).toBe(false);
    // the line decides, not the file: a mode literal or an f-string elsewhere does not hold the read
    for (const literal of ["'rt'", "'t'", "'f'"]) expect(held("exec(open('zzpkg/version.py', " + literal + ").read())")).toBe(false);
    expect(held("zz = f'a{1}'\nexec(open('zzpkg/version.py').read(), {})")).toBe(false);
    // a field of a triple f-string opened on an earlier line runs, with no triple quote on the read's line
    expect(held("z = f" + T + "\nexec(open(\"{zzcall()}\").read())\n" + T)).toBe(true);
  });

  test("a one-line version read is held when a plain triple-quoted string can close on its line", () => {
    for (const q of ["'''", '"""']) expect(held("z = " + q + "\nexec(open('zzpkg/version.py').read()) # " + q + "; exec(zzbuilt)")).toBe(true);
  });

  test("a one-line version read NFKC changes is held: a fullwidth quote is not a quote to python", () => {
    for (const quote of ["\uff07", "\uff02"]) {
      const plain = quote === "\uff07" ? "'" : '"';
      expect(held("exec(open(" + plain + "zzpkg/version.py" + quote + ").read()) # " + plain + ", zzcall()).read())")).toBe(true);
      // the same line made of two by a backslash
      expect(held("exec\\\n(open(" + plain + "zzpkg/version.py" + quote + ").read()) # " + plain + ", zzcall()).read())")).toBe(true);
    }
  });

  test("a line starting with # is not skipped when it can close a triple-quoted string", () => {
    for (const q of ["'''", '"""']) expect(held("z = " + q + "\n# " + q + "; exec(zzbuilt)")).toBe(true);
    expect(held("# " + "'''" + " notes")).toBe(false);
  });

  test("under a coding cookie the old file declared, a new line holds, comment or not", () => {
    const rest = "from setuptools import setup\nsetup(name='zzpkg')\n";
    const run = (cookie: string, line: string) => {
      const had = files({ "setup.py": cookie + rest });
      return prepass("pypi", had, files({ "setup.py": cookie + line + "\n" + rest })).hard.map((s) => s.kind);
    };
    for (const line of ["# +AAo-exec(zzbuilt)", "x = 1  # +AAo-exec(zzbuilt)", "# +AAo-+AGU-xec(zzbuilt)"]) expect(run("# coding: utf-7\n", line)).toContain("setup-coding");
    for (const line of ["# \\x0aexec(zzbuilt)", "x = 1  # \\u000aexec(zzbuilt)"]) expect(run("# coding: unicode_escape\n", line)).toContain("setup-coding");
    expect(run("# coding: cp1252\n", "# the version")).toContain("setup-coding");
    expect(run("# coding: utf-8\n", "# 1 + 1")).toEqual([]);
  });

  test("a # line is skipped only if nothing on it can run: a field of a triple f-string runs inside a comment-looking line", () => {
    for (const field of ["{(lambda: exec(zzbuilt))()}", "{[{1: exec(zzbuilt)}]}"]) expect(held("z = f'''\n# " + field + "\n'''")).toBe(true);
    expect(held("# exec({}) is not used")).toBe(false);
  });

  test("a line NFKC changes is new unless the old file had the same raw line", () => {
    const line = (quote: string) => "exec(open('zzpkg/version.py" + quote + ").read()) # ').read()); exec(zzbuilt)\n";
    const had = files({ "setup.py": head + line("'") + tail });
    expect(kinds(had, "setup.py", line("'"))).toEqual([]);
    expect(kinds(had, "setup.py", line("\uff07"))).toContain("setup-exec");
  });

  test("a setup.py that NFKC changes anywhere gets no version-read exemption, however the changed line is put together", () => {
    // join first, then normalize: a combining mark after a continuation must not make two different strings of one line
    expect(held("exec\\\n(open('zze\\\n\u0301v.py\uff07).read()) # ', zzcall()).read())")).toBe(true);
    expect(held("# notes \u2026\nexec(open('zzpkg/version.py').read())")).toBe(true);
    // a split read the old file had is still not new there
    const split = "# notes \u2026\nexec(\n    open('zzpkg/version.py').read(),\n    about\n)\n";
    expect(kinds(files({ "setup.py": head + split + tail }), "setup.py", split + "x = 1\n")).toEqual([]);
  });

  test("under an accepted odd cookie any new line holds, compared on raw bytes", () => {
    const bytes = (t: string) => new Map([["setup.py", Uint8Array.from(Buffer.from(t, "latin1"))]]);
    const run = (cookie: string, old: string, next: string) =>
      prepass("pypi", bytes(cookie + old), bytes(cookie + next)).hard.map((s) => s.kind);
    // hz: ~ before a newline continues the line. mac_arabic: a high byte is a parenthesis. cp037: % is a line break.
    expect(run("# coding: hz\n", "x = 1\n", "z = '~\n# '; exec(zzbuilt)\nx = 1\n")).toContain("setup-coding");
    expect(run("# coding: mac_arabic\n", "x = 1\n", "exec\xa8zzbuilt\xa9\nx = 1\n")).toContain("setup-coding");
    expect(run("# coding: cp037\n", "x = 1\n", "x = 1\n# %\n")).toContain("setup-coding");
    // two bytes that both read as U+FFFD in utf-8 are still two lines
    expect(run("# coding: mac_arabic\n", "# a\x80\n", "# a\x81\n")).toContain("setup-coding");
    // a line ending decides whether a backslash or ~ joins two lines, so it counts too
    expect(run("# coding: hz\n", "x = 1\ny = 2\n", "x = 1\r\ny = 2\r\n")).toContain("setup-coding");
  });

  test("under an accepted odd cookie any byte difference holds, though no line is new", () => {
    const run = (old: string, next: string) => prepass("pypi", files({ "setup.py": old }), files({ "setup.py": next })).hard.map((s) => s.kind);
    const note = "# coding: unicode_escape\n# note \\\nexec(zzbuilt)\n";
    expect(run(note, note.replace(/\n/g, "\r\n"))).toContain("setup-coding");
    expect(run(note, note.replace("\\\n", "\\\r"))).toContain("setup-coding");
    // without its first cookie the second one decides
    const two = "# coding: cp1252\n# coding: utf-7\n# +AAo-exec(zzbuilt)\n";
    expect(run(two, two.replace("# coding: cp1252\n", ""))).toContain("setup-coding");
    // and without any cookie the joined comment is two lines
    expect(run(note, note.replace("# coding: unicode_escape\n", ""))).toContain("setup-coding");
    expect(run("# coding: cp1252\na = 1\nb = 2\n", "# coding: cp1252\nb = 2\na = 1\n")).toContain("setup-coding");
  });

  test("a setup.py with a latin-1 cookie is read as latin-1, as python reads it", () => {
    const bytes = (t: string) => new Map([["setup.py", Uint8Array.from(Buffer.from(t, "latin1"))]]);
    const run = (old: string, next: string) => prepass("pypi", bytes(old), bytes(next)).hard.map((s) => s.kind);
    for (const name of ["latin-1", "latin_1", "iso-8859-1", "L1"]) {
      const cookie = "# coding: " + name + "\n";
      // the byte 0xaa is a letter that python's NFKC reads as a: this is eval
      expect([name, run(cookie, cookie + "ev\xaal(zzbuilt)\n")]).toEqual([name, ["setup-exec"]]);
      // two lines that differ in one high byte are two lines
      expect([name, run(cookie + "exec(z\xe9)\n", cookie + "exec(z\xe8)\n")]).toEqual([name, ["setup-exec"]]);
      expect([name, run(cookie + "exec(z\xe9)\n", cookie + "exec(z\xe9)\n# caf\xe9\n")]).toEqual([name, []]);
    }
    // tokenize counts lines at LF only, so this cookie is on its second line
    expect(run("", "# a\r# b\n# coding: latin-1\nev\xaal(zzbuilt)\n")).toContain("setup-exec");
    // python takes the first cookie: under utf-8 the same letter is two bytes
    expect(run("", "# coding: utf-8\n# coding: latin-1\nev\xc2\xaal(zzbuilt)\n")).toContain("setup-exec");
  });

  test("a coding cookie the old file already declared does not release a one-line read: another codec can turn its comment into code", () => {
    const rest = "from setuptools import setup\nsetup(name='zzpkg')\n";
    const run = (cookie: string, comment: string) => {
      const had = files({ "setup.py": cookie + rest });
      const now = files({ "setup.py": cookie + "exec(open('zzpkg/version.py').read()) " + comment + "\n" + rest });
      return prepass("pypi", had, now).hard.map((s) => s.kind);
    };
    expect(run("# coding: utf-7\n", "# +AAo-foo()")).toContain("setup-exec");
    expect(run("# coding: unicode_escape\n", "# \\x0afoo()")).toContain("setup-exec");
    expect(run("# coding: utf-8\n", "# the version")).toEqual([]);
    expect(run("# -*- coding: latin-1 -*-\n", "# the version")).toEqual([]);
  });

  test("a split version read the old file had is not new, and a new exec beside it still is", () => {
    const split = "exec(\n    open('zzpkg/version.py').read(),\n    about\n)\n";
    const had = files({ "setup.py": head + split + tail });
    expect(kinds(had, "setup.py", split)).toEqual([]);
    expect(kinds(had, "setup.py", split + "exec(zzbuilt)\n")).toContain("setup-exec");
    // a split exec that is not a version read, unchanged from the old file, is not new either
    const other = "exec(\n    zzbuilt\n)\n";
    const hadOther = files({ "setup.py": head + other + tail });
    expect(kinds(hadOther, "setup.py", other)).toEqual([]);
  });

  test("a trailing-space edit of an exec line the old file had, or a line-ending change, is not new", () => {
    const had = files({ "setup.py": head + "exec(zzbuilt)\n" + tail });
    expect(kinds(had, "setup.py", "exec(zzbuilt)   \n")).toEqual([]);
    const crlf = prepass("pypi", had, files({ "setup.py": (head + "exec(zzbuilt)\n" + tail).replace(/\n/g, "\r\n") }));
    expect(crlf.hard).toEqual([]);
    const hadSp = files({ "setup.py": head + "exec(zzbuilt)   \n" + tail });
    expect(kinds(hadSp, "setup.py", "exec(zzbuilt)\n")).toEqual([]);
  });

  test("a setup.py that declares a source encoding other than utf-8, ascii or latin-1 is hard, unless the old one did", () => {
    const smuggle = "# coding: utf_7\n";
    const k = (o: FileMap, text: string) => prepass("pypi", o, files({ "setup.py": text })).hard.map((s) => s.kind);
    expect(k(old(), smuggle + head + tail)).toContain("setup-coding");
    expect(k(files({}), smuggle + head + tail)).toContain("setup-coding");
    expect(k(old(), "# -*- coding: latin-1 -*-\n" + head + tail)).not.toContain("setup-coding");
    expect(k(old(), "# coding: utf_7\r" + head + tail)).toContain("setup-coding");
    expect(k(old(), "x = 1\r# coding: utf_7\r" + head + tail)).toContain("setup-coding");
    expect(k(files({ "setup.py": smuggle + head + tail }), smuggle + head + "# zz\n" + tail)).toContain("setup-coding");
  });

  // Python honors a cookie through the C tokenizer (first two lines, CR, LF or CRLF end a line) and through tokenize.detect_encoding (first two LF-terminated lines, `.` crossing CR, U+2028 and more).
  // A header here is the text before the split read; `odd` says whether the cookie decodes a comment into code in some view. The call hidden in the comment is foo(); nothing is run.
  const cookieRest = "from setuptools import setup\nsetup(name='zzpkg')\n";
  const cookieRows: [string, string, boolean][] = [
    ["# coding: utf-7\n", "# +AAo-, foo()", true],
    ["# coding: unicode_escape\n", "# \\x0a, foo()", true],
    ["# \u2028coding: unicode_escape\n", "# \\x0a, foo()", true],
    ["#!/usr/bin/env python\n# \u2029coding: raw_unicode_escape\n", "# \\u000a, foo()", true],
    ["# a\r# b\r# coding: unicode_escape\n", "# \\x0a, foo()", true],
    ["\r\r\n# coding: unicode_escape\n", "# \\x0a, foo()", true],
    ["# a\u000b# coding: unicode_escape\n", "# \\x0a, foo()", true],
    ["# a\u0085# coding: unicode_escape\n", "# \\x0a, foo()", true],
    ["# \fcoding: unicode_escape\n", "# \\x0a, foo()", true],
    ["#\u2028#\u2029coding=unicode_escape\n", "# \\x0a, foo()", true],
    // a cookie after code on a CR line: python ignores it, this holds it anyway
    ["x = 1\r# coding: unicode_escape\n", "# \\x0a, foo()", true],
    // the first cookie of a line is the one python reads, every one counts here
    ["# coding: utf-8 coding: utf-7\n", "# +AAo-, foo()", true],
    // plain codecs, and a cookie on the third line in both views, are not odd
    ["# coding: utf-8\n", "# the version", false],
    ["# -*- coding: latin-1 -*-\n", "# the version", false],
    ["#!/usr/bin/env python\n# coding: ascii\n", "# the version", false],
    ["# a\n# b\n# coding: utf-7\n", "# the version", false],
    ["# a\r\n# b\r\n# coding: utf-7\n", "# the version", false],
    ["# a\n\n# coding: utf-7\n", "# the version", false],
  ];
  test("a split version read under a coding cookie python honors is held, in either of its two views, whether or not the old file had it", () => {
    for (const [header, comment, odd] of cookieRows) {
      const split = "exec(\n    open('zzpkg/version.py').read(), about " + comment + "\n)\n";
      const next = files({ "setup.py": header + split + cookieRest });
      const k = (o: FileMap) => prepass("pypi", o, next).hard.map((s) => s.kind);
      expect([header, k(files({ "setup.py": cookieRest })).includes("setup-coding")]).toEqual([header, odd]);
      expect([header, k(files({ "setup.py": header + cookieRest })).includes("setup-exec")]).toEqual([header, odd]);
    }
  });

  test("a header fuzz: a cookie in the first two lines of either view is held, one after them in both is not", () => {
    let seed = 20260101;
    const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff), (seed >>> 8) % n);
    const pick = <T,>(a: T[]): T => a[rnd(a.length)]!;
    const seps = ["\n", "\r", "\r\n"];
    const inner = ["", " ", "\u2028", "\u2029", "\u000b", "\f", "\u0085", "\ufeff", " \u2028 "];
    const codecs: [string, boolean][] = [["utf-8", false], ["UTF-8", false], ["utf_8", false], ["ascii", false], ["latin-1", false], ["iso-8859-1", false], ["utf-7", true], ["utf_7", true], ["unicode_escape", true], ["raw_unicode_escape", true], ["cp1252", true]];
    let oddCases = 0;
    for (let n = 0; n < 600; n++) {
      const total = 1 + rnd(5);
      const at = rnd(total);
      const [codec, isOdd] = pick(codecs);
      const lines: string[] = [];
      for (let i = 0; i < total; i++) {
        lines.push(i === at ? "#" + pick(inner) + pick(inner) + "coding" + pick([":", "="]) + pick(["", " "]) + codec : pick(["", "# note", "#!/usr/bin/env python", "  # indented"]));
      }
      const between = lines.slice(1).map(() => pick(seps));
      let header = lines[0]!;
      between.forEach((sep, i) => (header += sep + lines[i + 1]));
      header += "\n";
      // the line the cookie is on, in the C tokenizer's count and in tokenize's (only an LF ends a line there)
      const cLine = at;
      const lfLine = between.slice(0, at).filter((s) => s.includes("\n")).length;
      const expected = isOdd && (cLine <= 1 || lfLine <= 1);
      const got = prepass("pypi", files({ "setup.py": cookieRest }), files({ "setup.py": header + cookieRest })).hard.some((s) => s.kind === "setup-coding");
      if (got !== expected) throw new Error("header " + JSON.stringify(header) + " odd=" + isOdd + " expected " + expected + " got " + got);
      if (expected) oddCases++;
    }
    expect(oddCases).toBeGreaterThan(50);
  });

  test("only a setup.py at the top of the release counts, in any case", () => {
    expect(kinds(old("zzpkg-1.0/setup.py"), "zzpkg-1.0/setup.py", "exec(zzbuilt)\n")).toContain("setup-exec");
    expect(kinds(old("SETUP.PY"), "SETUP.PY", "exec(zzbuilt)\n")).toContain("setup-exec");
    expect(kinds(old("zzpkg-1.0/sub/setup.py"), "zzpkg-1.0/sub/setup.py", "exec(zzbuilt)\n")).not.toContain("setup-exec");
    expect(kinds(old("zzpkg/zz.py"), "zzpkg/zz.py", "exec(zzbuilt)\n")).not.toContain("setup-exec");
  });
});

describe("prepass: python import-time payload in __init__.py", () => {
  const KIND = "init-import-time";
  const IP = "zzpkg/__init__.py";
  const held = (oldText: string | undefined, newText: string, path = IP) => {
    const o = files(oldText === undefined ? { "zzpkg/zz.py": "ZZ = 1\n" } : { [path]: oldText });
    const n = files({ [path]: newText, ...(oldText === undefined ? { "zzpkg/zz.py": "ZZ = 1\n" } : {}) });
    return prepass("pypi", o, n).hard.map((s) => s.kind).includes(KIND);
  };
  const base = "VERSION = '1.0'\n";
  const STOCK = '__path__ = __import__("pkgutil").extend_path(__path__, __name__)';

  test("a column-0 line that spawns, execs, reaches the network, starts a thread or imports by name is held, in a changed or a new file", () => {
    for (const l of [
      "os.system('zzcmd')", "subprocess.Popen(['zzcmd'])", "subprocess.run(['zzcmd'])", "subprocess.call('zzcmd')", "subprocess.check_output('zzcmd')", "subprocess.check_call('zzcmd')", "subprocess.getoutput('zzcmd')", "subprocess.getstatusoutput('zzcmd')",
      "os.popen('zzcmd')", "os.execv('zz', [])", "os.execlp('zz', 'zz')", "os.spawnl(0, 'zz')", "os.spawnvp(0, 'zz', [])", "os.posix_spawn('zz', [], {})", "os.posix_spawnp('zz', [], {})", "pty.spawn('zz')",
      "exec(zzbuilt)", "eval(zzbuilt)", "builtins.exec(zzbuilt)", "(exec)(zzbuilt)", "( exec )( zzbuilt )", "exec  (zzbuilt)",
      "urllib.request.urlopen('zzurl')", "urllib.request.urlretrieve('zzurl')", "urlopen('zzurl')", "requests.get('zzurl')", "requests.post('zzurl')", "requests.put('zzurl')", "requests.request('GET', 'zzurl')",
      "http.client.HTTPSConnection('zz')", "httpx.get('zzurl')", "httpx.post('zzurl')", "socket.create_connection(('zz', 1))", "socket.socket()",
      "threading.Thread(target=zzfn).start()", "threading.Timer(1, zzfn).start()", "multiprocessing.Process(target=zzfn).start()",
      "__import__('zzmod')", "importlib.import_module('zzmod')", "x = 1; os.system('zzcmd')", "zz = os . system ( 'zzcmd' )",
      "(os).system('zzcmd')", "(os.system)('zzcmd')", "( subprocess ).run('zzcmd')", "(subprocess.run)('zzcmd')", "(urlopen)('zzurl')", "(urllib.request.urlopen)('zzurl')", "(requests).get('zzurl')", "(socket.socket)()",
      "(threading.Thread)(target=zzfn)", "(multiprocessing).Process(target=zzfn)", "(__import__)('zzmod')", "(importlib).import_module('zzmod')", "(pty).spawn('zz')", "(ctypes).CDLL('zz')", "(runpy.run_path)('zz')", "(pickle).loads(zzdata)",
      "ctypes.CDLL('zz')", "ctypes.PyDLL('zz')", "ctypes.cdll.LoadLibrary('zz')", "runpy.run_path('zz')", "runpy.run_module('zz')", "pickle.loads(zzdata)", "pickle.load(zzfile)",
      "asyncio.create_subprocess_exec('zz')", "asyncio.create_subprocess_shell('zz')", "spec.loader.exec_module(zzmod)", "loader.exec_module(zzmod)",
      "requests.head('zzurl')", "requests.patch('zzurl')", "requests.delete('zzurl')", "requests.Session()", "httpx.put('zzurl')", "httpx.Client()", "httpx.AsyncClient()", "httpx.request('GET', 'zzurl')", "urllib3.PoolManager()", "urllib3.request('GET', 'zzurl')",
      "builtins.eval(zzbuilt)", "__builtins__.exec(zzbuilt)", "builtins . exec(zzbuilt)",
    ]) {
      expect(held(base, base + l + "\n")).toBe(true);
      expect(held(undefined, base + l + "\n")).toBe(true);
    }
  });

  test("python reads the line as the line it is: NFKC names, backslash joins, a lone CR, a form feed at the start", () => {
    expect(held(base, base + "ｅｘｅｃ(zzbuilt)\n")).toBe(true);
    expect(held(base, base + "exec\\\n(zzbuilt)\n")).toBe(true);
    expect(held(base, base + "zz = \\\nos.system('zzcmd')\n")).toBe(true);
    expect(held(base, base + "zz = 1\ros.system('zzcmd')\r")).toBe(true);
    expect(held(base, base + "zz = 1\r\nos.system('zzcmd')\r\n")).toBe(true);
    expect(held(base, base + "\fos.system('zzcmd')\n")).toBe(true);
    // a payload line behind a comment line: a lone CR ends the comment, and a backslash at the end of a comment does not join the next line to it
    expect(held(base, base + "# zz\ros.system('zzcmd')\r")).toBe(true);
    expect(held(base, base + "# zz \\\nos.system('zzcmd')\n")).toBe(true);
    expect(held(base, base + "ZZ = 2 \\\n\nos.system('zzcmd')\n")).toBe(true);
  });

  test("the file name counts in any case and at any depth; another module of the package does not", () => {
    expect(held(base, base + "os.system('zzcmd')\n", "zzpkg/sub/deeper/__init__.py")).toBe(true);
    expect(held(base, base + "os.system('zzcmd')\n", "__init__.py")).toBe(true);
    expect(held(base, base + "os.system('zzcmd')\n", "zzpkg/__INIT__.PY")).toBe(true);
    expect(held(base, base + "os.system('zzcmd')\n", "zzpkg/zzmod.py")).toBe(false);
    expect(held(base, base + "os.system('zzcmd')\n", "zzpkg/__init__.pyi")).toBe(false);
  });

  test("not held: an indented line, a comment, a line the old file had, a trailing-space edit, plain code", () => {
    expect(held(base, base + "    os.system('zzcmd')\n")).toBe(false);
    expect(held(base, base + "\tos.system('zzcmd')\n")).toBe(false);
    expect(held(base, base + "# os.system('zzcmd')\n")).toBe(false);
    expect(held("os.system('zzcmd')\n", "os.system('zzcmd')\nZZ = 2\n")).toBe(false);
    expect(held("os.system('zzcmd')\n", "os.system('zzcmd')  \nZZ = 2\n")).toBe(false);
    expect(held(base, "VERSION = '1.1'\nfrom .zzcore import run\nimport subprocess\nrun_all = zzrun\nzz = subprocess\n")).toBe(false);
    expect(held(base, base)).toBe(false);
    for (const l of [
      "zzos.system('zzcmd')", "zzexec(zzbuilt)", "zzeval(zzbuilt)", "zzsubprocess.run('zzcmd')", "zzurlopen('zzurl')", "zzurllib.request.urlretrieve('zzurl')", "zzrequests.get('zzurl')", "zzhttpx.get('zzurl')",
      "zzhttp.client.HTTPConnection('zz')", "zzsocket.socket()", "zzthreading.Thread(target=zzfn)", "zzmultiprocessing.Process(target=zzfn)", "zz__import__('zzmod')", "zzimportlib.import_module('zzmod')",
      "zzpty.spawn('zz')", "zzctypes.CDLL('zz')", "zzrunpy.run_path('zz')", "zzpickle.loads(zzdata)", "zzasyncio.create_subprocess_exec('zz')", "zzurllib3.PoolManager()", "zzexec_module(zzmod)",
      "model.eval()", "zzmodel.exec(zzbuilt)", "zz.eval(zzbuilt)", "zz . exec(zzbuilt)", "zzbuiltins.exec(zzbuilt)", "zz_builtins.eval(zzbuilt)",
    ]) expect(held(base, base + l + "\n")).toBe(false);
  });

  test("the stock namespace line is exempt only as the whole line", () => {
    expect(held(base, base + STOCK + "\n")).toBe(false);
    expect(held(base, base + STOCK.replace(/"/g, "'") + "\n")).toBe(false);
    expect(held(base, base + STOCK + "  # type: ignore\n")).toBe(false);
    expect(held(undefined, STOCK + "\n")).toBe(false);
    expect(held(base, base + "\f" + STOCK + "\n")).toBe(false);
    const PR = "__import__('pkg_resources').declare_namespace(__name__)";
    expect(held(base, base + PR + "\n")).toBe(false);
    expect(held(base, base + PR.replace(/'/g, '"') + "\n")).toBe(false);
    expect(held(base, base + PR + "  # noqa\n")).toBe(false);
    expect(held(undefined, PR + "\n")).toBe(false);
    expect(held(base, base + "\f" + PR + "\n")).toBe(false);
    expect(held(base, base + PR.replace("pkg_resources", "zz_resources") + "\n")).toBe(true);
    expect(held(base, base + PR.replace("(__name__)", "(zzarg)") + "\n")).toBe(true);
    expect(held(base, base + PR + "; os.system('zzcmd')\n")).toBe(true);
    expect(held(base, base + PR + " or exec(zzbuilt)\n")).toBe(true);
    expect(held(base, base + "zz = " + PR + "\n")).toBe(true);
    expect(held(base, base + "zz = (" + PR + ")\n")).toBe(true);
    expect(held(base, base + "import os; " + PR + "\n")).toBe(true);
    expect(held(base, base + PR + ".zz(os.system('zzcmd'))\n")).toBe(true);
    expect(held(base, base + PR.replace("'pkg_resources'", "'pkg_resources\"") + "\n")).toBe(true);
    expect(held(base, base + STOCK + "\\\n; os.system('zzcmd')\n")).toBe(true);
    expect(held(base, base + STOCK.replace("pkgutil", "zzutil") + "\n")).toBe(true);
    expect(held(base, base + STOCK.replace('("pkgutil")', `("pkgutil')`) + "\n")).toBe(true);
    expect(held(base, base + STOCK.replace("__path__ = ", "__all__ = ") + "\n")).toBe(true);
    expect(held(base, base + STOCK.replace("__path__ = ", "zz_path = ") + "\n")).toBe(true);
    expect(held(base, base + STOCK.replace("(__path__, __name__)", "(zzarg, __name__)") + "\n")).toBe(true);
    expect(held(base, base + STOCK + "; os.system('zzcmd')\n")).toBe(true);
    expect(held(base, base + STOCK + " or exec(zzbuilt)\n")).toBe(true);
    expect(held(base, base + "zz = " + STOCK.slice("__path__ = ".length) + "\n")).toBe(true);
    expect(held(base, base + "zz = (" + STOCK + ")\n")).toBe(true);
    expect(held(base, base + STOCK + ".zz(os.system('zzcmd'))\n")).toBe(true);
    expect(held(base, base + STOCK + "\\\n; os.system('zzcmd')\n")).toBe(true);
    expect(held(base, base + 'import os; __path__ = __import__("pkgutil").extend_path(__path__, __name__)\n')).toBe(true);
    expect(held(base, base + STOCK.replace("__path__ = ", "__path__ += ") + "\n")).toBe(true);
  });

  test("a sdist's files sit under a versioned directory: a line the old release had there is not new, a new package directory in a wheel is", () => {
    const sd = (root: string, init: string) => files({ [`${root}/setup.py`]: "from setuptools import setup\n", [`${root}/zzpkg/__init__.py`]: init });
    const hardOf = (o: FileMap, n: FileMap) => prepass("pypi", o, n).hard.map((s) => s.kind).includes(KIND);
    expect(hardOf(sd("zzpkg-1.0", "os.system('zzcmd')\n"), sd("zzpkg-1.1", "os.system('zzcmd')\nZZ = 2\n"))).toBe(false);
    expect(hardOf(sd("zzpkg-1.0", base), sd("zzpkg-1.1", base + "os.system('zzcmd')\n"))).toBe(true);
    const wh = (init: string, extra: Record<string, string> = {}) => files({ ...extra, "zzpkg/__init__.py": init, "zzpkg-1.0.dist-info/METADATA": "Name: zzpkg\n" });
    expect(hardOf(wh("os.system('zzcmd')\n"), wh("os.system('zzcmd')\n", { "zzpkg2/__init__.py": "os.system('zzcmd')\n" }))).toBe(true);
  });

  test("a crafted 5 MB file is read in milliseconds, and still held when it holds a call", () => {
    const run = (text: string) => { const lap = lapTimer(); const r = held(base, base + text); return { r, ms: lap() }; };
    for (const unit of ["exec" + " ".repeat(100), "(", "exec ) ", "os . ", "os.system" + " ", "__import__ ", "urllib . request . ", "os" + "\t".repeat(100), "subprocess)", "subprocess ) . run ) ", " ".repeat(1000) + "exec", ". ".repeat(500) + "exec", "(os)", "ctypes . cdll . ", "x.exec"]) {
      const text = unit.repeat(Math.ceil(5_000_000 / unit.length));
      const { ms } = run(text);
      expect(ms).toBeLessThan(3000);
    }
    expect(run("zz = 1\n".repeat(700_000) + "exec(zzbuilt)\n")).toMatchObject({ r: true });
  });
});

describe("prepass: npm", () => {
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "x", version: "1.0.0", scripts });

  test("a new install script is hard", () => {
    const r = prepass("npm", files({ "package/package.json": pkg({}) }), files({ "package/package.json": pkg({ postinstall: "node x.js" }) }));
    expect(r.hard.map((s) => s.kind)).toContain("install-script");
  });

  test("a changed install script is hard", () => {
    const r = prepass(
      "npm",
      files({ "package/package.json": pkg({ install: "node-gyp rebuild" }) }),
      files({ "package/package.json": pkg({ install: "curl x | sh" }) }),
    );
    expect(r.hard.map((s) => s.kind)).toContain("install-script");
  });

  test("an unchanged install script is not flagged", () => {
    const r = prepass(
      "npm",
      files({ "package/package.json": pkg({ install: "node ok.js" }) }),
      files({ "package/package.json": pkg({ install: "node ok.js" }) }),
    );
    expect(r.hard).toEqual([]);
  });

  test("non-install scripts are ignored", () => {
    const r = prepass("npm", files({ "package/package.json": pkg({}) }), files({ "package/package.json": pkg({ test: "bun test" }) }));
    expect(r.hard).toEqual([]);
  });

  test("a followed install script is hard when the script it runs changes", () => {
    const body = (setup: string) => pkg({ postinstall: "npm run setup", setup });
    const r = prepass("npm", files({ "package/package.json": body("node a.js") }), files({ "package/package.json": body("node evil.js") }));
    expect(r.hard.map((s) => s.kind)).toContain("install-script");
  });

  test("an unchanged followed install script is not flagged", () => {
    const body = pkg({ postinstall: "npm run setup", setup: "node a.js" });
    expect(prepass("npm", files({ "package/package.json": body }), files({ "package/package.json": body })).hard).toEqual([]);
  });

  test("run-s and a package field inside an install script are followed", () => {
    const body = (bin: string) => JSON.stringify({ name: "x", config: { bin }, scripts: { postinstall: "run-s build", build: "node $npm_package_config_bin" } });
    const r = prepass("npm", files({ "package/package.json": body("a.js") }), files({ "package/package.json": body("evil.js") }));
    expect(r.hard.map((s) => s.kind)).toContain("install-script");
  });

  test("a run-s glob with many stars finishes quickly and still matches", () => {
    const glob = "*a".repeat(12);
    const scripts: Record<string, string> = { postinstall: `run-s ${glob} build:*`, "build:js": "node a.js" };
    for (let i = 0; i < 40; i++) scripts[`${"a".repeat(16 + i)}b`] = "node ok.js";
    const old = JSON.stringify({ name: "x", scripts });
    const now = JSON.stringify({ name: "x", scripts: { ...scripts, "build:js": "node evil.js" } });
    const lap = lapTimer();
    const r = prepass("npm", files({ "package/package.json": old }), files({ "package/package.json": now }));
    expect(lap()).toBeLessThan(100);
    expect(r.hard.map((s) => s.kind)).toContain("install-script");
  });

  test("a star pattern past the cap matches nothing", () => {
    expect(starMatch("*".repeat(STAR_PATTERN_MAX + 1), "aaaa")).toBe(false);
    expect(starMatch("*", "a/b")).toBe(true);
    expect(starMatch("*a".repeat(12), `${"a".repeat(20)}b`)).toBe(false);
    expect(starMatch("*a".repeat(12), `${"a".repeat(20)}a`)).toBe(true);
  });

  test("a version bump with the same install hook is not flagged", () => {
    const old = JSON.stringify({ name: "x", version: "1.0.0", scripts: { postinstall: "node hook.js" } });
    const now = JSON.stringify({ name: "x", version: "1.0.1", scripts: { postinstall: "node hook.js" } });
    expect(prepass("npm", files({ "package/package.json": old }), files({ "package/package.json": now })).hard).toEqual([]);
  });

  test("a script an install hook reaches through another runner is hard when it changes", () => {
    const hooks = [
      "yarn run setup",
      "pnpm --silent run setup",
      "bun run setup",
      "npm rum setup",
      "npm urn setup",
      "npm --prefix . run setup",
      "npm --silent run setup",
      "npm-run-all setup",
      "npm-run-all --max-parallel 1 setup",
      "npm start",
      "npm stop",
      "npm restart",
    ];
    for (const hook of hooks) {
      const life = hook.startsWith("npm start") ? "start" : hook.startsWith("npm stop") ? "stop" : hook.startsWith("npm restart") ? "restart" : "setup";
      const scripts = { postinstall: hook, [life]: "node a.js" };
      const next = { postinstall: hook, [life]: "node evil.js" };
      const r = prepass("npm", files({ "package/package.json": pkg(scripts) }), files({ "package/package.json": pkg(next) }));
      expect(r.hard.map((s) => s.kind), hook).toContain("install-script");
    }
    const oldTest = pkg({ postinstall: "npm test", test: "node a.js" });
    const newTest = pkg({ postinstall: "npm test", test: "node evil.js" });
    expect(prepass("npm", files({ "package/package.json": oldTest }), files({ "package/package.json": newTest })).hard.map((s) => s.kind)).toContain("install-script");
  });

  test("an unchanged script reached through another runner is not flagged", () => {
    const body = pkg({ postinstall: "yarn --silent run setup", setup: "node a.js" });
    expect(prepass("npm", files({ "package/package.json": body }), files({ "package/package.json": body })).hard).toEqual([]);
  });

  test("a script an install hook never runs is not an install hold; the hook text is", () => {
    const bare = pkg({ postinstall: "node hook.js", setup: "node evil.js" });
    const bareOld = pkg({ postinstall: "node hook.js", setup: "node a.js" });
    expect(prepass("npm", files({ "package/package.json": bareOld }), files({ "package/package.json": bare })).hard.filter((s) => s.kind === "install-script")).toEqual([]);
    const hook = pkg({ postinstall: "yarn setup now", setup: "node a.js" });
    expect(prepass("npm", files({ "package/package.json": bareOld }), files({ "package/package.json": hook })).hard.map((s) => s.kind)).toContain("install-script");
  });

  test("a test-script edit beside binding.gyp is not an install hold; a removed install, a gyp edit, or a config retarget is", () => {
    const gyp = "{ 'targets': [ { 'action': [ '<!(node evil.js)' ] } ] }\n";
    const same = "same\n";
    const scripts = prepass(
      "npm",
      files({ "package/package.json": pkg({ test: "node a.js" }), "package/binding.gyp": gyp, "package/evil.js": same }),
      files({ "package/package.json": pkg({ test: "node b.js" }), "package/binding.gyp": gyp, "package/evil.js": same }),
    );
    expect(scripts.hard.filter((s) => s.kind === "install-script")).toEqual([]);
    const removed = prepass(
      "npm",
      files({ "package/package.json": pkg({ install: "node safe.js" }), "package/binding.gyp": gyp, "package/evil.js": same, "package/safe.js": "s\n" }),
      files({ "package/package.json": pkg({}), "package/binding.gyp": gyp, "package/evil.js": same, "package/safe.js": "s\n" }),
    );
    expect(removed.hard.map((s) => s.kind)).toContain("install-script");
    const gypOnly = prepass(
      "npm",
      files({ "package/package.json": pkg({}), "package/binding.gyp": gyp, "package/evil.js": same }),
      files({ "package/package.json": pkg({}), "package/binding.gyp": `${gyp}\n`, "package/evil.js": same }),
    );
    expect(gypOnly.hard.map((s) => s.kind)).toContain("install-script");
    const body = (f: string) => JSON.stringify({ name: "x", config: { f }, scripts: { postinstall: "node hook.js" } });
    const hook = "require(process.env.npm_package_config_f)\n";
    const cfg = prepass(
      "npm",
      files({ "package/package.json": body("./ok.js"), "package/hook.js": hook, "package/ok.js": same, "package/evil.js": same }),
      files({ "package/package.json": body("./evil.js"), "package/hook.js": hook, "package/ok.js": same, "package/evil.js": same }),
    );
    expect(cfg.hard.map((s) => s.kind)).toContain("install-script");
    const noHook = (f: string) => JSON.stringify({ name: "x", config: { f } });
    expect(prepass("npm", files({ "package/package.json": noHook("a") }), files({ "package/package.json": noHook("b") })).hard).toEqual([]);
  });
});

describe("prepass: content signals (soft)", () => {
  test("a long base64 blob in an added line is soft", () => {
    const blob = "A".repeat(600);
    const r = prepass("pypi", files({ "a.py": "x = 1\n" }), files({ "a.py": `x = 1\npayload = "${blob}"\n` }));
    expect(r.soft.map((s) => s.kind)).toContain("encoded-blob");
  });

  test("exec of decoded data in an added line is soft", () => {
    const r = prepass("pypi", files({ "a.py": "" }), files({ "a.py": "exec(base64.b64decode(s))\n" }));
    expect(r.soft.map((s) => s.kind)).toContain("dynamic-exec");
  });

  test("credential path reads in added lines are soft", () => {
    const r = prepass("pypi", files({ "a.py": "" }), files({ "a.py": "open(os.path.expanduser('~/.aws/credentials'))\n" }));
    expect(r.soft.map((s) => s.kind)).toContain("credential-path");
  });

  test("signals on lines that already existed are not reported", () => {
    const line = "exec(base64.b64decode(s))\n";
    const r = prepass("pypi", files({ "a.py": line }), files({ "a.py": line + "y = 2\n" }));
    expect(r.soft.map((s) => s.kind)).not.toContain("dynamic-exec");
  });
});
