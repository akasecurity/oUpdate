#!/bin/bash
# Test copy of os-update: constants point at a temp dir of stubs and the root-owner check accepts the current user (the only edits).
set -u
H=$(cd "$(dirname "$0")" && pwd)/os-update
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
ME=$(id -un)
# The helper only runs on macOS (BSD stat). On another system the one owner-and-mode read is swapped for its GNU form so the rest of the helper is still run; the macOS form stays pinned by a row in test/os-update-script.test.ts.
STATEXPR='s/^$//'; [ "$(uname)" = Darwin ] || { STATEXPR="s|/usr/bin/stat -f '%Su %Sp'|/usr/bin/stat -c '%U %A'|"; echo "note: $(uname): owner check read with stat -c (macOS keeps stat -f)"; }
sed -e "$STATEXPR" -e "s|^SU=.*|SU=$D/su|" -e "s|^FDE=.*|FDE=$D/fde|" -e "s|^CONF=.*|CONF=$D/conf|" -e "s|\"\$1\" = root|\"\$1\" = $ME|" "$H" > "$D/h"; chmod 755 "$D/h"
# An in-place edit of the helper copy that works with BSD and GNU sed.
setconf() { sed "s|^CONF=.*|CONF=$1|" "$D/h" > "$D/h.new" && cat "$D/h.new" > "$D/h"; }
for s in su fde; do
  cat > "$D/$s" <<EOS
#!/bin/bash
echo "\$@" >> $D/$s.calls
exit \$(cat $D/$s.rc 2>/dev/null || echo 0)
EOS
  chmod 755 "$D/$s"
done
chmod 700 "$D"
L="macOS Example 27.2.1-24Z99"
conf() { printf '%s\n' "$@" > "$D/conf"; chmod 644 "$D/conf"; }
pass=0; fail=0
t() { want=$1; shift; out=$("$@" 2>&1); rc=$?; if [ "$rc" = "$want" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL rc=$rc want=$want: $* :: $out"; fi; }
calls() { cat "$D/$1.calls" 2>/dev/null; }
reset() { rm -f "$D/su.calls" "$D/fde.calls" "$D/su.rc" "$D/fde.rc"; }
ok() { if [ "$(calls "$1")" = "$2" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL calls of $1: want [$2] got [$(calls "$1")]"; fi; }
conf "$L" "macOS Other 28.0-1"
# install: the one allowed argv, no restart option
reset; t 0 "$D/h" install "$L"; ok su "-i $L"; ok fde ""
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
# authrestart: exactly fdesetup authrestart
reset; t 0 "$D/h" authrestart; ok fde "authrestart"; ok su ""
reset; t 2 "$D/h" authrestart extra; ok fde ""
reset; t 2 "$D/h" authrestart -delayminutes 0; ok fde ""
# no other row: no reboot, shutdown, restart, update, empty
for row in reboot shutdown restart halt "install-restart" "" "-R" "--restart"; do reset; t 2 "$D/h" $row; ok fde ""; ok su ""; done
# the helpers' rc comes through
reset; echo 5 > "$D/su.rc"; t 5 "$D/h" install "$L"
reset; echo 6 > "$D/fde.rc"; t 6 "$D/h" authrestart
# the allow-list must be root-only: group-writable, a link, a missing file, an open directory
reset; conf "$L"; chmod 664 "$D/conf"; t 2 "$D/h" install "$L"; ok su ""
reset; conf "$L"; rm -f "$D/conf2"; ln -s "$D/conf" "$D/conf2"; setconf "$D/conf2"; t 2 "$D/h" install "$L"; setconf "$D/conf"; ok su ""
reset; rm -f "$D/conf"; t 2 "$D/h" install "$L"; ok su ""
reset; conf "$L"; chmod 770 "$D"; t 2 "$D/h" install "$L"; chmod 700 "$D"; ok su ""
# authrestart does not read the allow-list
reset; rm -f "$D/conf"; t 0 "$D/h" authrestart; ok fde "authrestart"
echo "pass=$pass fail=$fail"
