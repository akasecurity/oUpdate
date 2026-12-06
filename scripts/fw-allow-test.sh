#!/bin/bash
# Test copy of fw-allow: constants point at a temp dir and the root-owner check accepts the current user (the only edits).
set -u
H=$(cd "$(dirname "$0")" && pwd)/fw-allow
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
B=$(/usr/bin/readlink -f /opt/homebrew/opt/tailscale/bin/tailscaled) && [ -x "$B" ] || { echo "skip: needs the installed tailscale formula"; exit 0; }
OLD=/opt/homebrew/Cellar/tailscale/1.102.5/bin/tailscaled
ME=$(id -un)
sed -e "s|^FW=.*|FW=$D/fw|" -e "s|^CONF=.*|CONF=$D/conf|" -e "s|\"\$1\" = root|\"\$1\" = $ME|" "$H" > "$D/h"; chmod 755 "$D/h"
cat > "$D/fw" <<EOS
#!/bin/bash
echo "\$@" >> $D/calls
case "\$1" in
  --getglobalstate) cat $D/state ;;
  --listapps) cat $D/apps; if [ -e $D/fail ]; then exit 1; fi ;;
esac
EOS
chmod 755 "$D/fw"; chmod 700 "$D"
echo "Firewall is enabled. (State = 1)" > "$D/state"
printf '1 : %s \n             (Allow incoming connections)\n2 : %s \n             (Allow incoming connections)\n3 : /opt/homebrew/Cellar/other/9/bin/tailscaled \n             (Allow incoming connections)\n4 : /usr/sbin/sshd \n' "$B" "$OLD" > "$D/apps"
conf() { printf '%s\n' "$@" > "$D/conf"; chmod 644 "$D/conf"; }
GOOD="ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale|adhoc"
pass=0; fail=0
t() { want=$1; shift; out=$("$@" 2>&1); rc=$?; if [ "$rc" = "$want" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL rc=$rc want=$want: $* :: $out"; fi; echo "$out" > "$D/last"; }
conf "$GOOD"
t 0 "$D/h" ts --check; grep -q "allowed: $B" "$D/last" || { echo FAIL allowed text; fail=$((fail+1)); }
printf '4 : /usr/sbin/sshd \n' > "$D/apps"; t 3 "$D/h" ts --check
echo "Firewall is disabled. (State = 0)" > "$D/state"; t 4 "$D/h" ts --check; echo "Firewall is enabled. (State = 1)" > "$D/state"
t 2 "$D/h" nope --check
t 2 "$D/h" '../ts' --check
t 2 "$D/h" 'a b'
t 2 "$D/h" ts --bogus
t 2 "$D/h" ts --check extra
t 2 "$D/h"
conf "$GOOD" "$GOOD"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale/1.102.5|adhoc"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt|adhoc"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale|devid:ABCDE12345"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale|devid:abc"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale|whatever"; t 2 "$D/h" ts --check
conf "ts|/opt/homebrew/opt/tailscale/../tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale|adhoc"; t 2 "$D/h" ts --check
conf "ts|bin/tailscaled|/opt/homebrew/Cellar/tailscale|adhoc"; t 2 "$D/h" ts --check
conf "$GOOD"; chmod 664 "$D/conf"; t 2 "$D/h" ts --check
conf "$GOOD"; rm -f "$D/conf2"; ln -s "$D/conf" "$D/conf2"; sed -i '' "s|^CONF=.*|CONF=$D/conf2|" "$D/h"; t 2 "$D/h" ts --check; sed -i '' "s|^CONF=.*|CONF=$D/conf|" "$D/h"
chmod 770 "$D"; t 2 "$D/h" ts --check; chmod 700 "$D"
# a listed but blocked binary is not allowed
printf '1 : %s \n             (Block incoming connections)\n' "$B" > "$D/apps"; t 3 "$D/h" ts --check
printf '1 : %s \n             (Allow incoming connections)\n' "$B" > "$D/apps"; t 0 "$D/h" ts --check
# a failed listing fails the command and removes nothing
touch "$D/fail"; : > "$D/calls"; t 2 "$D/h" ts --check
printf '1 : %s \n2 : %s \n' "$B" "$OLD" > "$D/apps"
: > "$D/calls"; t 2 "$D/h" ts --remove-stale; grep -q -- --remove "$D/calls" && { echo "FAIL remove-stale removed after a failed listing: $(cat $D/calls)"; fail=$((fail+1)); }
rm -f "$D/fail"
# apply and remove-stale call order
printf '1 : %s \n2 : %s \n3 : /opt/homebrew/Cellar/other/9/bin/tailscaled \n4 : /usr/sbin/sshd \n5 : /opt/homebrew/Cellar/tailscale/1.102.5/bin/other \n' "$B" "$OLD" > "$D/apps"
: > "$D/calls"; t 0 "$D/h" ts; grep -qx -- "--add $B" "$D/calls" && grep -qx -- "--unblockapp $B" "$D/calls" || { echo "FAIL apply calls: $(cat $D/calls)"; fail=$((fail+1)); }
: > "$D/calls"; t 0 "$D/h" ts --remove-stale; [ "$(grep -c -- --remove "$D/calls")" = 1 ] && grep -qx -- "--remove $OLD" "$D/calls" || { echo "FAIL remove-stale calls: $(cat $D/calls)"; fail=$((fail+1)); }
echo "pass=$pass fail=$fail"
