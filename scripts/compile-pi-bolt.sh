#!/usr/bin/env bash
#
# compile-pi-bolt.sh — AOT-compile little-coder's extensions into Pi-Bolt
#
# Companion to fetch-pi-bolt.sh. Pi-Bolt's `pi-bolt compile` bakes the
# installed extensions into the executable: they then run as machine code
# (bundled, type-stripped, AOT-compiled at build time) instead of being
# transpiled by jiti from TypeScript at every start.
#
# What gets compiled in:
#   - every extension folder in .pi/extensions/ (including the _shared/
#     support folder they import from), and
#   - the bundled npm-package extensions the launcher loads via
#     bundledPackageArgs() (the littleCoder.packages list in package.json).
# Extensions the bundler cannot build are left out automatically and load
# from their files at runtime — the compile names them and says why.
# (With the farm placed inside this repo — required, see below — the whole
# current set compiles in.)
#
#   Usage:
#     ./scripts/compile-pi-bolt.sh
#
#   Output (in pi-bolt-runtime/, gitignored):
#     pi-bolt-runtime/pi-compiled/pi          <- the executable to run
#     pi-bolt-runtime/pi-compiled/pi-bolt.txt <- same release manifest
#     pi-bolt-runtime/pi-compiled/package.json
#
#   bin/little-coder-bolt.mjs prefers pi-compiled/pi over the plain binary
#   when both are present and the release versions match.
#
# Two placement constraints (both discovered empirically against
# Pi-Bolt 1.4.9):
#   1. The scratch agent directory holding symlinks to our extensions must
#      live INSIDE this repo (.pi-bolt-compile-scratch/). The bundler
#      resolves bare imports (sharp, open, vscode-languageserver-protocol,
#      ...) by walking up from each extension's folder; a farm outside the
#      repo has no node_modules above it and several extensions fail to
#      compile in.
#   2. The --out destination must live OUTSIDE the repo. The compiler's
#      .compile-* work folder lands beside --out and mirrors the project
#      tree; with --out inside the repo the mirror contains the work folder
#      itself and the final copy fails with "cp returned EINVAL (cannot
#      copy ... to a subdirectory of self)". We therefore build in
#      ~/.pi-bolt-builds/ and move the result into pi-bolt-runtime/.
#
# Notes:
#   - The first compile downloads the release's runtime + compile kit
#     (~53 MB on Linux), SHA-256-verified against the release's signed
#     SHA256SUMS. A non-installed (vendored) binary keeps no cache, so every
#     compile re-checks them; a compile of the current version takes about
#     1-4 min plus the download.
#   - "Compiled in" is fingerprinted by the source files (size + mtime).
#     Edit an extension and the binary transparently loads that one from
#     its files again (with a warning) until you re-run this script.
#
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME_DIR="$REPO/pi-bolt-runtime"
STOCK="$RUNTIME_DIR/pi"
FINAL_OUT="$RUNTIME_DIR/pi-compiled"

if [ ! -x "$STOCK" ]; then
  echo "error: $STOCK not found — run ./scripts/fetch-pi-bolt.sh first" >&2
  exit 1
fi

BUILD_HOME="${PI_BOLT_BUILD_HOME:-$HOME/.pi-bolt-builds}"
BUILD_OUT="$BUILD_HOME/build-$$"

SCRATCH="$REPO/.pi-bolt-compile-scratch"

cleanup() {
  rm -rf "$SCRATCH" "$BUILD_OUT"
}
trap cleanup EXIT

# --- 1. Scratch agent dir: symlink farm over our extension sources --------
# `pi-bolt compile` compiles "the agent directory's extensions folder";
# symlinks keep this a zero-copy view of the repo (and keep the compile's
# change-detection fingerprints pointed at the real repo files).
rm -rf "$SCRATCH" "$FINAL_OUT" "$BUILD_OUT"
mkdir -p "$SCRATCH/extensions"

EXT_DIR="$REPO/.pi/extensions"
for d in "$EXT_DIR"/*/; do
  ln -sfn "${d%/}" "$SCRATCH/extensions/$(basename "$d")"
done

# Bundled npm-package extensions (same set the launcher passes with -e).
PKGS="$(node -p "
  try {
    (JSON.parse(require('fs').readFileSync('$REPO/package.json', 'utf8'))
      .littleCoder?.packages ?? []).join(' ')
  } catch { '' }
")"
for pkg in $PKGS; do
  src="$REPO/node_modules/$pkg"
  [ -d "$src" ] || {
    echo "warning: $pkg is in littleCoder.packages but not installed; skipping" >&2
    continue
  }
  # Unique, filesystem-friendly name: @scope/name -> scope-name
  sanitized="$(echo "$pkg" | sed 's|^@||; s|/|-|g')"
  ln -sfn "$src" "$SCRATCH/extensions/$sanitized"
done

echo "==> compiling extensions into Pi-Bolt"
echo "    farm:    $SCRATCH"
echo "    build:   $BUILD_OUT"
echo "    final:   $FINAL_OUT"

# --- 2. Compile (outside the repo — see constraint 2 above) ---------------
# --out DIR: build the new executable into DIR, install nothing. Works with
# our vendored (non-installer) binary; a plain "pi-bolt compile" refuses to
# run outside an installation.
mkdir -p "$BUILD_OUT"
PI_CODING_AGENT_DIR="$SCRATCH" "$STOCK" compile --out "$BUILD_OUT/pi-compiled"

# --- 3. Move the result into the repo + report ----------------------------
if [ ! -x "$BUILD_OUT/pi-compiled/pi" ]; then
  echo "error: compile produced no executable in $BUILD_OUT/pi-compiled" >&2
  exit 1
fi
mv "$BUILD_OUT/pi-compiled" "$FINAL_OUT"

# --- 4. Sibling runtime assets ---------------------------------------------
# The compiled binary resolves <exeDir>/theme/<name>.json, <exeDir>/assets/,
# <exeDir>/export-html/, <exeDir>/photon_rs_bg.wasm, <exeDir>/native/ at
# runtime (Bun-binary layout: assets must sit NEXT TO the executable).
# The stock fetch installs them into $RUNTIME_DIR/, but this binary's exeDir
# is $FINAL_OUT/ - without its own copy, a settings.json theme ("dark")
# makes startup fail with ENOENT + "Fell back to the system theme".
# pi-start is a runtime payload member the binary may use (the release
# payload ships it next to the binary), so it is copied like the rest.
for asset in theme assets export-html photon_rs_bg.wasm native pi-start; do
  if [ -e "$RUNTIME_DIR/$asset" ]; then
    rm -rf "$FINAL_OUT/$asset"
    cp -r "$RUNTIME_DIR/$asset" "$FINAL_OUT/$asset"
  fi
done

echo "==> done. Compiled binary at: $FINAL_OUT/pi"
echo "    Verify:  $FINAL_OUT/pi --version"
echo "    Next:    node bin/little-coder-bolt.mjs   (it prefers the compiled binary)"
