#!/bin/bash
# Windows: the app from a clean worktree of the commit, the NSIS setup, and the signed update patch made against the real files
# of the oldest supported version. Run in Git Bash:   bash scripts/release/build-windows.sh <version> <commit>
# Needs release.env: BS_WORK, BS_BASE_WINDOWS (the unpacked base install), BS_PREREQ_DIR, the key (BS_KEY_FILE), optionally BS_PGO_SCRIPT.
# The notes of the release are in $BS_WORK/notes-<version>.txt. update.json is in neither tree: a published patch must not hold
# a token, and must not overwrite a copy's own file. Outputs: $BS_WORK/out/BetterSPICE-<version>-Windows-Patch.exe, the setup.
. "$(dirname "$0")/lib.sh"
args_version_commit "$@"
need BS_BASE_WINDOWS BS_PREREQ_DIR
[ -f "$BS_KEY_FILE" ] || die "the signing key file is missing: $BS_KEY_FILE"
[ -f "$(notes_file)" ] || die "write the release notes first: $(notes_file)"
W="$BS_WORK"; OUT="$W/out"; SRC="$W/src-$VERSION"
export RUSTFLAGS="--remap-path-prefix=$USERPROFILE=~"   # no home-folder path in the binaries (cargo puts registry paths in panic messages)
export CARGO_TARGET_DIR="$W/target-win" CARGO_BUILD_JOBS="${BS_JOBS:-6}" TEMP="$W/tmp" TMP="$W/tmp" BSPICE_PORT=1 PYTHONIOENCODING=utf-8
[ -z "$(git -C "$BS_REPO" status --porcelain --untracked-files=no -- Cargo.toml src-tauri/tauri.conf.json)" ] || die "uncommitted changes in the version files: build from a commit that carries them"
step "worktree at $COMMIT (catalog from: $BS_CATALOG_FROM)"
[ ! -e "$SRC" ] || git -C "$BS_REPO" worktree remove --force "$SRC"
make_tree "$SRC"
cd "$SRC" || exit 1
mkdir -p target/installer-stage/prereq target/installer-stage/ti target/models-stage target/update-stage
cp "$BS_PREREQ_DIR/vc_redist.x64.exe" target/installer-stage/prereq/ || die "vc_redist.x64.exe missing in BS_PREREQ_DIR"
cp "$BS_PREREQ_DIR/PSpice for TI/PSpice-For-TI_setup.exe" target/installer-stage/ti/ || die "PSpice setup missing in BS_PREREQ_DIR"
printf '{"repo":"%s","token":""}' "$BS_GITHUB_REPO" > target/update-stage/update.json   # an EMPTY token: a release never carries one
rm -f "$CARGO_TARGET_DIR"/release/bundle/nsis/*setup.exe
step "bs-patch"
cargo build -p bs-update --release --bin bs-patch 2>&1 | grep -E "^error|Finished"
cp "$CARGO_TARGET_DIR/release/bs-patch.exe" "$OUT/bs-patch.exe"
step "npm ci and the UI"
(cd ui && npm ci --no-audit --no-fund 2>&1 | tail -1 && npm run build 2>&1 | tail -3)
if [ -n "${BS_PGO_SCRIPT:-}" ]; then
  step "profile-guided build: instrumented run, training, merge"
  PGO="$W/pgo-$VERSION"; rm -rf "$PGO"
  bash "$BS_PGO_SCRIPT" gen "$SRC" "$PGO" > "$OUT/pgo-$VERSION-gen.log" 2>&1
  grep -q PGO-GEN-OK "$OUT/pgo-$VERSION-gen.log" || die "pgo gen failed"
  export RUSTFLAGS="$RUSTFLAGS -Cprofile-use=$PGO/pgo.profdata"
fi
cd "$SRC/src-tauri" || exit 1
step "app"
../ui/node_modules/.bin/tauri build --config tauri.bundle.json --config tauri.update.json --config tauri.ti.json --config tauri.prereq.json 2>&1 | tail -3 | cut -c1-160
PRODUCT_NAME=$(node -p "require('./tauri.conf.json').productName") || die "no product name in tauri.conf.json"
SETUP="$CARGO_TARGET_DIR/release/bundle/nsis/${PRODUCT_NAME}_${VERSION}_x64-setup.exe"
[ -f "$SETUP" ] || die "no $VERSION setup (is the version in src-tauri/tauri.conf.json $VERSION?)"
cp "$SETUP" "$OUT/BetterSPICE-$VERSION-Windows-Setup.exe"
if [ -n "${BS_PGO_SCRIPT:-}" ]; then
  step "pgo check: the identity hashes, FMA path and BSPICE_NO_FMA=1, with the release flags"
  bash "$BS_PGO_SCRIPT" check "$SRC" "$PGO" "-Cprofile-use=$PGO/pgo.profdata" 2>&1 | tail -6 | tee "$OUT/pgo-$VERSION-check.log"
  grep -q PGO-CHECK-OK "$OUT/pgo-$VERSION-check.log" || die "PGO CHANGED A RESULT BIT: stopped"
fi
step "tree"
SZ="${BS_7Z:-/c/Program Files/7-Zip/7z.exe}"
T="$W/tree-$VERSION"; python -c "import shutil,sys;shutil.rmtree(sys.argv[1],ignore_errors=True)" "$T/raw" "$T/new"; mkdir -p "$T/new"
# the fresh setup can still be locked (virus scan) right after the build: unpack again until the app is there
for k in 1 2 3 4 5 6; do "$SZ" x -y -bso0 -bsp0 "-o$T/raw" "$SETUP"; [ -f "$T/raw/betterspice.exe" ] && break; echo "unpack try $k failed, waiting"; sleep 20; done
for x in betterspice.exe bspice.exe; do cp "$T/raw/$x" "$T/new/"; done
for x in examples parts docs icons vendor; do [ -e "$T/raw/$x" ] && cp -r "$T/raw/$x" "$T/new/"; done
[ -f "$T/new/betterspice.exe" ] && [ -f "$T/new/bspice.exe" ] || die "the new tree has no app"
[ ! -e "$T/new/update.json" ] || die "update.json in the new tree"
"$T/new/bspice.exe" --version
step "patch from the real $BS_BASE_VERSION files"
rm -f "$OUT/BetterSPICE-$VERSION-Windows-Patch.exe"
"$OUT/bs-patch.exe" make --base "$BS_BASE_WINDOWS" --new "$T/new" --version "$VERSION" --from "$BS_BASE_VERSION" --platform windows-x64 \
  --commit "${COMMIT:0:8}" --date "$(date +%F)" --key "$BS_KEY_FILE" --notes-file "$(notes_file)" --runner "$OUT/bs-patch.exe" --out "$OUT/BetterSPICE-$VERSION-Windows-Patch.exe"
"$OUT/bs-patch.exe" info "$OUT/BetterSPICE-$VERSION-Windows-Patch.exe" | grep -E "removed|files,|version|from" | cut -c1-110
cd "$BS_REPO" || exit 1
git worktree remove --force "$SRC"
for x in "$T/new/betterspice.exe" "$T/new/bspice.exe" "$OUT/BetterSPICE-$VERSION-Windows-Patch.exe"; do
  echo "home-folder strings in $(basename "$x"): $(grep -caiE "${USERNAME:-nobody-here}" "$x")"
done
echo WINDOWS-BUILT
