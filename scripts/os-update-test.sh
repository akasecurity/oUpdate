#!/bin/bash
# Test copy of os-update: constants point at a temp dir of stubs and the root-owner check accepts the current user (the only edits).
set -u
H=$(cd "$(dirname "$0")" && pwd)/os-update
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
ME=$(id -un)
# The helper only runs on macOS (BSD stat). On another system the one owner-and-mode read is swapped for its GNU form so the rest of the helper is still run; the macOS form stays pinned by a row in test/os-update-script.test.ts.
STATEXPR='s/^$//'; [ "$(uname)" = Darwin ] || { STATEXPR="s|/usr/bin/stat -f '%Su %Sp'|/usr/bin/stat -c '%U %A'|"; echo "note: $(uname): owner check read with stat -c (macOS keeps stat -f)"; }
sed -e "$STATEXPR" -e "s|^SU=.*|SU=$D/su|" -e "s|^FDE=.*|FDE=$D/fde|" -e "s|^CONF=.*|CONF=$D/conf|" -e "s|^OWNERF=.*|OWNERF=$D/owner|" -e "s|\"\$1\" = root|\"\$1\" = $ME|" "$H" > "$D/h"; chmod 755 "$D/h"
# An in-place edit of the helper copy that works with BSD and GNU sed.
setconf() { sed "s|^CONF=.*|CONF=$1|" "$D/h" > "$D/h.new" && cat "$D/h.new" > "$D/h"; }
for s in su fde; do
  cat > "$D/$s" <<EOS
#!/bin/bash
echo "\$@" >> $D/$s.calls
case " \$* " in *" --stdinpass "*|*" -inputplist "*) cat > $D/$s.stdin ;; esac
echo "stub $s output" >&2
exit \$(cat $D/$s.rc 2>/dev/null || echo 0)
EOS
  chmod 755 "$D/$s"
done
chmod 700 "$D"
L="macOS Example 27.2.1-24Z99"
conf() { printf '%s\n' "$@" > "$D/conf"; chmod 644 "$D/conf"; }
owner() { printf '%s\n' "$1" > "$D/owner"; chmod 644 "$D/owner"; }
# The canary is built from parts so no file of the repo carries it whole.
PW="cana""ry-pw-$$-x y"
PWHEX=$(printf '%s' "$PW" | od -An -tx1 | tr -d ' \n')
pw() { printf '%s\n' "$PW"; }
pass=0; fail=0
t() { want=$1; shift; out=$("$@" 2>&1); rc=$?; if [ "$rc" = "$want" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL rc=$rc want=$want: $* :: $out"; fi; }
# tp: as t, with the canary password as the one line on stdin; tn: the stdin text is the 2nd argument.
tp() { want=$1; shift; out=$(pw | "$@" 2>&1); rc=$?; if [ "$rc" = "$want" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL rc=$rc want=$want: $* :: $out"; fi; LASTOUT=$out; }
tn() { want=$1; input=$2; shift 2; out=$(printf "$input" | "$@" 2>&1); rc=$?; if [ "$rc" = "$want" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL rc=$rc want=$want: $* :: $out"; fi; LASTOUT=$out; }
calls() { cat "$D/$1.calls" 2>/dev/null; }
# stdin of the stub: exactly this text reached it (a file the stub wrote, kept out of the helper's output)
stdin_is() { if [ "$(cat "$D/su.stdin" 2>/dev/null; echo x)" = "$1"$'\n'x ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL stdin of su: want [$1] got [$(cat "$D/su.stdin" 2>/dev/null)]"; fi; }
noleak() { # the password is in no argv a stub saw and not in what the helper printed
  if grep -qF -- "$PW" "$D/su.calls" "$D/fde.calls" 2>/dev/null || printf '%s' "$LASTOUT" | grep -qF -- "$PW" || printf '%s' "$LASTOUT" | grep -qF -- "$PWHEX"; then fail=$((fail+1)); echo "FAIL the password leaked into an argv or the helper's output"; else pass=$((pass+1)); fi; }
reset() { rm -f "$D/su.calls" "$D/fde.calls" "$D/su.rc" "$D/fde.rc" "$D/su.stdin" "$D/fde.stdin"; }
ok() { if [ "$(calls "$1")" = "$2" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL calls of $1: want [$2] got [$(calls "$1")]"; fi; }
conf "$L" "macOS Other 28.0-1"; owner "$ME"
# install: arm the authenticated restart (plist on fdesetup's stdin), then the one softwareupdate call with --restart and the password line twice
reset; tp 0 "$D/h" install "$L"; ok fde "authrestart -delayminutes -1 -inputplist"; ok su "-i $L --restart --user $ME --stdinpass"; stdin_is "$PW"$'\n'"$PW"; noleak
if [ "$(cat "$D/fde.stdin")" = "$(printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Username</key><string>%s</string><key>Password</key><string>%s</string></dict></plist>' "$ME" "$PW")" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL plist on fdesetup stdin: [$(cat "$D/fde.stdin")]"; fi
# control bytes a plist cannot carry are refused before anything runs
reset; tn 2 "ab\001cd\n" "$D/h" install "$L"; ok su ""; ok fde ""
reset; tn 2 "ab\037cd\n" "$D/h" install "$L"; ok su ""; ok fde ""
reset; tn 0 "ab\tcd\n" "$D/h" install "$L"; ok su "-i $L --restart --user $ME --stdinpass"
# the helper says the arm happened, on stderr, only after fdesetup returned 0
reset; tp 0 "$D/h" install "$L"; case "$LASTOUT" in *"the authenticated restart is armed"*) pass=$((pass+1)) ;; *) fail=$((fail+1)); echo "FAIL no armed line: [$LASTOUT]" ;; esac
reset; echo 6 > "$D/fde.rc"; tp 6 "$D/h" install "$L"; case "$LASTOUT" in *"is armed"*) fail=$((fail+1)); echo "FAIL armed line after a failed arm" ;; *) pass=$((pass+1)) ;; esac
# the plist is XML-escaped: & < > in the password; softwareupdate gets the raw line twice
reset; XP='a&b<c>d'; tn 0 "$XP\n" "$D/h" install "$L"; case "$(cat "$D/fde.stdin")" in *"<key>Password</key><string>a&amp;b&lt;c&gt;d</string>"*) pass=$((pass+1)) ;; *) fail=$((fail+1)); echo "FAIL plist escape: [$(cat "$D/fde.stdin")]" ;; esac; stdin_is "$XP"$'\n'"$XP"
# arm failure: nothing is installed, the arm's exit code comes through, no password in the text
reset; echo 6 > "$D/fde.rc"; tp 6 "$D/h" install "$L"; ok su ""; noleak
# softwareupdate failing after the arm: its code comes through (the arm stays, as the helper's header says)
reset; echo 5 > "$D/su.rc"; tp 5 "$D/h" install "$L"; ok fde "authrestart -delayminutes -1 -inputplist"; noleak
# a label that is not a whole line of the list: refused, nothing run
reset; t 2 "$D/h" install "macOS Example"; ok su ""
reset; t 2 "$D/h" install "macOS Example 27.2.1-24Z9"; ok su ""
reset; t 2 "$D/h" install "macOS Third 1.0"; ok su ""
# bad labels, bad counts
for bad in "" "-i" "-$L" "$L;id" "\$(id)" "$L
x" "a|b" "a/b"; do reset; t 2 "$D/h" install "$bad"; ok su ""; done
reset; t 2 "$D/h" install; ok su ""
reset; t 2 "$D/h" install "$L" extra; ok su ""
reset; t 2 "$D/h" install "$L" -R; ok su ""
# the label check does not depend on the caller's locale: an accented letter and a full-width letter are refused under a UTF-8 locale too
for bad in "macOS Exampl$(printf '\303\251') 1.0" "macOS $(printf '\357\274\241') 1.0"; do reset; LC_ALL=en_US.UTF-8 t 2 "$D/h" install "$bad"; ok su ""; done
# authrestart is no row any more: refused, nothing run
reset; t 2 "$D/h" authrestart; ok fde ""; ok su ""
# no other row: no reboot, shutdown, restart, update, empty
for row in reboot shutdown restart halt "install-restart" "authrestart" "" "-R" "--restart"; do reset; t 2 "$D/h" $row; ok fde ""; ok su ""; done
# the helpers' rc comes through
# the allow-list must be root-only: group-writable, a link, a missing file, an open directory
reset; conf "$L"; chmod 664 "$D/conf"; t 2 "$D/h" install "$L"; ok su ""
reset; conf "$L"; rm -f "$D/conf2"; ln -s "$D/conf" "$D/conf2"; setconf "$D/conf2"; t 2 "$D/h" install "$L"; setconf "$D/conf"; ok su ""
reset; rm -f "$D/conf"; t 2 "$D/h" install "$L"; ok su ""
reset; conf "$L"; chmod 770 "$D"; t 2 "$D/h" install "$L"; chmod 700 "$D"; ok su ""
# the password: one line on stdin, never argv; the owner comes from the root-only owner file
reset; tn 2 "" "$D/h" install "$L"; ok su ""
reset; tn 2 "\n" "$D/h" install "$L"; ok su ""
reset; "$D/h" install "$L" < /dev/null > "$D/o" 2>&1; rc=$?; if [ "$rc" = 2 ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL no stdin: rc=$rc"; fi; ok su ""
reset; tn 2 "no-newline" "$D/h" install "$L"; ok su ""
reset; tn 2 "$PW\r\n" "$D/h" install "$L"; ok su ""; noleak
reset; tn 2 "$PW\000x\n" "$D/h" install "$L"; ok su ""; noleak
reset; tn 2 "$PW\nmore\n" "$D/h" install "$L"; ok su ""; noleak
reset; tn 2 "$PW" "$D/h" install "$L"; ok su ""; noleak
reset; tn 2 "$(printf 'q%.0s' $(seq 1 300))$PW\n" "$D/h" install "$L"; ok su ""; noleak
reset; tn 2 "a\nb\n" "$D/h" install "$L"; ok su ""
reset; tn 2 "ab\ncd" "$D/h" install "$L"; ok su ""
reset; tn 2 "ab\r\n" "$D/h" install "$L"; ok su ""
reset; tn 2 "a\rb\n" "$D/h" install "$L"; ok su ""
reset; tn 2 "a\000b\n" "$D/h" install "$L"; ok su ""
reset; tn 2 "\000\n" "$D/h" install "$L"; ok su ""
reset; tn 0 "$(printf 'p%.0s' $(seq 1 256))\n" "$D/h" install "$L"; ok su "-i $L --restart --user $ME --stdinpass"
reset; tn 2 "$(printf 'p%.0s' $(seq 1 257))\n" "$D/h" install "$L"; ok su ""
reset; tn 2 "$(printf 'p%.0s' $(seq 1 300))\n" "$D/h" install "$L"; ok su ""
reset; tn 2 "$(printf 'p%.0s' $(seq 1 5000))" "$D/h" install "$L"; ok su ""
# a password with every character a shell or an argv reader could take for syntax arrives whole
reset; SYN="a\"b'c\$d\\\\e\`f g;h|i&j<k>l*m?n[o]p{q}r(s)t#u~v-w"; tn 0 "$SYN\n" "$D/h" install "$L"; ok su "-i $L --restart --user $ME --stdinpass"; if [ "$(cat "$D/su.stdin")" = "$(printf "$SYN")"$'\n'"$(printf "$SYN")" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL syntax password changed on the way: [$(cat "$D/su.stdin")]"; fi
# a terminal on stdin is refused: no prompt
reset; python3 - "$D/h" "$L" <<'PY'
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], [sys.argv[1], "install", sys.argv[2]])
try:
    while os.read(fd, 1024): pass
except OSError: pass
_, st = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(st))
PY
rc=$?; if [ "$rc" = 2 ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL tty stdin: rc=$rc"; fi; ok su ""
# the owner file: missing, open, a link, empty, two lines, a bad name: refused, nothing run; the owner is never read from argv
reset; rm -f "$D/owner"; tp 2 "$D/h" install "$L"; ok su ""
reset; owner "$ME"; chmod 664 "$D/owner"; tp 2 "$D/h" install "$L"; ok su ""
reset; owner "$ME"; rm -f "$D/owner2"; ln -s "$D/owner" "$D/owner2"; sed "s|^OWNERF=.*|OWNERF=$D/owner2|" "$D/h" > "$D/h2"; chmod 755 "$D/h2"; tp 2 "$D/h2" install "$L"; ok su ""
for bad in "" "Root" "a b" "x;id" "-root" "1abc" "a$(printf 'b%.0s' $(seq 1 40))"; do reset; owner "$bad"; tp 2 "$D/h" install "$L"; ok su ""; done
reset; printf 'one\ntwo\n' > "$D/owner"; chmod 644 "$D/owner"; tp 2 "$D/h" install "$L"; ok su ""
reset; printf '%s\njunk' "$ME" > "$D/owner"; chmod 644 "$D/owner"; tp 2 "$D/h" install "$L"; ok su ""
reset; printf '%s\n\n' "$ME" > "$D/owner"; chmod 644 "$D/owner"; tp 2 "$D/h" install "$L"; ok su ""
reset; owner "$ME"; tp 2 "$D/h" install "$L" --user root; ok su ""
reset; conf "$L" "macOS Other 28.0-1"; owner "$ME"; tp 0 "$D/h" install "macOS Other 28.0-1"; ok su "-i macOS Other 28.0-1 --restart --user $ME --stdinpass"
# softwareupdate's own text comes through and holds no password (the stub prints its own line only)
reset; echo 9 > "$D/su.rc"; tp 9 "$D/h" install "$L"; noleak; case "$LASTOUT" in *"stub su output"*) pass=$((pass+1)) ;; *) fail=$((fail+1)); echo "FAIL softwareupdate's text was not passed through: [$LASTOUT]" ;; esac
echo "pass=$pass fail=$fail"
