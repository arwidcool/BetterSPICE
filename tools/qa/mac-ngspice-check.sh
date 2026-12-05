#!/bin/bash
# U1: the Mac app loads its bundled ngspice under the hardened runtime. Run on a Mac against a built or installed app:
#   bash tools/qa/mac-ngspice-check.sh /Applications/BetterSPICE.app
# Checks: the bundle's signature holds (codesign --verify --deep --strict); both executables have the hardened runtime
# and the disable-library-validation entitlement; libngspice.dylib and every code model carry a valid signature; and
# bspice ngspice on a two-resistor divider returns V(OUT) = 2.5 V. On 1.0.0 the last check fails with "different Team IDs".
APPDIR=$1
[ -d "$APPDIR" ] || { echo "usage: mac-ngspice-check.sh <BetterSPICE.app>"; exit 2; }
F=0
ok() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1${3:+: $3}"; F=$((F+1)); fi; }
NG="$APPDIR/Contents/Resources/vendor/ngspice/bin"
T=$(mktemp -d)

codesign --verify --deep --strict --verbose=2 "$APPDIR" > $T/verify.txt 2>&1
ok 'codesign --verify --deep --strict on the app' $? "$(tail -1 $T/verify.txt)"

for exe in betterspice bspice; do
  f="$APPDIR/Contents/MacOS/$exe"
  codesign -dv "$f" > $T/dv.txt 2>&1
  grep -q 'flags=.*runtime' $T/dv.txt; ok "$exe: hardened runtime on" $? "$(grep flags= $T/dv.txt)"
  { codesign -d --entitlements - --xml "$f" 2>/dev/null || codesign -d --entitlements :- "$f" 2>/dev/null; } > $T/ent.txt
  grep -q 'com.apple.security.cs.disable-library-validation' $T/ent.txt; ok "$exe: disable-library-validation entitlement" $? "no such entitlement"
done

n=0
while IFS= read -r -d '' lib; do
  n=$((n+1))
  codesign --verify --strict "$lib" > $T/lib.txt 2>&1 || ok "signature of ${lib#$NG/}" 1 "$(tail -1 $T/lib.txt)"
done < <(find "$NG" -type f \( -name '*.dylib' -o -name '*.cm' \) -print0)
[ "$n" -gt 1 ]; ok "ngspice library and code models found and checked ($n files)" $? "only $n"

printf 'divider\nV1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.op\n.end\n' > $T/div.cir
BSPICE_PORT=1 "$APPDIR/Contents/MacOS/bspice" ngspice $T/div.cir --timeout 60 > $T/ng.json 2> $T/ng.err < /dev/null
python3 -c "
import json, sys
s = {x['name']: x['values'][0] for x in json.load(open(sys.argv[1]))['series']}
sys.exit(0 if abs(s['V(OUT)'] - 2.5) < 1e-9 else 1)" $T/ng.json 2>/dev/null
ok 'bspice ngspice: the divider returns V(OUT) = 2.5 V' $? "$(head -c 300 $T/ng.err; head -c 300 $T/ng.json)"

rm -rf "$T"
echo "mac-ngspice-check: $F failed"
exit $((F > 0))
