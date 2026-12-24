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
#   Environment:
#     PI_BOLT_BUILD_HOME    Build dirs + kit cache home (default ~/.pi-bolt-builds)
#     PI_BOLT_KIT_CACHE     Kit-cache root (default $PI_BOLT_BUILD_HOME/kit-cache)
#     PI_BOLT_NO_CACHE=1    Ignore the cache: always the old plain compile
#                           (pi-bolt re-downloads its kit every run)
#     PI_BOLT_VERSION       Release tag to fetch the kit/runtime for: a
#                           "bolt-vX.Y.Z" tag, a bare "X.Y.Z", or "latest"
#                           (resolved via the GitHub API). Default: read from
#                           pi-bolt-runtime/pi-bolt.txt (zero network).
#     PI_BOLT_KIT_PLATFORM  Force the kit/runtime asset platform name
#                           (debug/test override of the auto-detected one)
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
#   - A compile needs the release's compile kit (~9 MB) + bun runtime
#     (~44 MB; 37-52 MB together). pi-bolt normally fetches them into "the
#     installation's cache" - which our vendored (non-installer) binary has
#     no, so without help EVERY compile re-downloaded them. This script now
#     keeps its own persistent cache instead:
#         ${PI_BOLT_KIT_CACHE:-$PI_BOLT_BUILD_HOME/kit-cache}/<tag>/<platform>/
#           kit/       <- unpacked pi-bolt-kit-<platform>.tar.gz (holds kit.json)
#           runtime/   <- unpacked pi-bolt-runtime-<platform>.tar.gz (holds bun)
#           SHA256SUMS <- the release checksums recorded at fetch time
#     <platform> is what pi-bolt keys these assets on (linux-x64,
#     linux-x64-musl, linux-arm64, darwin-arm64): the baseline/jit CPU
#     variants SHARE one kit - the compile picks the CPU baseline via env,
#     not via the download. On a cache HIT the script passes --kit/--runtime
#     folders to pi-bolt compile and touches NO network at all; on a MISS it
#     downloads both archives + the release SHA256SUMS once, verifies every
#     SHA-256 (same machinery as fetch-pi-bolt.sh), and publishes the cache
#     atomically. The release tag comes from pi-bolt-runtime/pi-bolt.txt
#     (or PI_BOLT_VERSION), so a version bump changes the cache key and
#     invalidates the old entry automatically.
#   - The compile stages .pibolt-plugins INSIDE the kit folder it is given
#     (it mutates it), so the cached kit is never compiled from directly:
#     the script makes a per-build copy of the cached kit and passes that,
#     keeping the cache pristine and two concurrent compiles safe. A
#     --runtime folder must contain a `bun` executable - the release payload
#     in pi-bolt-runtime/ does NOT (the vendored pi only acts as bun when
#     BUN_BE_BUN=1, and the compile strips that), so the runtime does need
#     its own (once-per-release, cached) download.
#   - Fallback: whenever the kit/runtime cannot be provided - MISS with no
#     network, missing/unparsable pi-bolt.txt, unsupported platform, SHA
#     mismatch - or when the compile REJECTS the cached ones (an older
#     pi-bolt without --kit/--runtime, a kit that does not match the binary)
#     - the script warns and runs the old plain compile instead. A compile
#     that used to work never hard-fails; it just pays pi-bolt's own
#     per-run download again.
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
DL_TMP=""   # set by the cache-miss download; freed on the first success

cleanup() {
  rm -rf "$SCRATCH" "$BUILD_OUT" ${DL_TMP:+"$DL_TMP"}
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

# --- 1.5 Compile kit + runtime: our own persistent cache --------------------
# `pi-bolt compile` needs the release's compile kit + bun runtime and would
# download them into "the installation's cache" it does not have here (see
# header), so we resolve the release tag + platform, look in our cache, and
# pass --kit/--runtime (which must go TOGETHER) when we have both. On a HIT
# the compile then does no network at all; on a MISS we download + SHA-256
# verify once (same patterns as fetch-pi-bolt.sh) and publish atomically.
REPO_URL="https://github.com/opensec-git/Pi-Bolt"
API_URL="https://api.github.com/repos/opensec-git/Pi-Bolt"

# Pick the checksum tool once: stock macOS has no sha256sum (it has shasum).
if command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1" | awk '{print $1}'; }
else
  sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
fi

# Release tag of the vendored binary: PI_BOLT_VERSION wins ("bolt-vX.Y.Z",
# bare "X.Y.Z", or "latest" resolved via the GitHub API like fetch-pi-bolt.sh
# does); else read the release manifest sitting next to the binary (no
# network). Prints nothing when the tag cannot be determined.
detect_tag() {
  local v="${PI_BOLT_VERSION:-}" tag ver
  case "$v" in
    bolt-v*) printf '%s' "$v"; return ;;
    latest)
      tag="$(curl -fsSL -H "Accept: application/vnd.github+json" \
        "$API_URL/releases/latest" \
        | grep -oE '"tag_name":\s*"bolt-v[^"]+"' | head -1 | sed 's/.*"\(bolt-v[^"]*\)".*/\1/' || true)"
      if [ -z "$tag" ]; then
        tag="$(curl -fsSI "$REPO_URL/releases/latest" \
          | tr -d '\r' \
          | grep -i '^location:' | head -1 \
          | sed 's/.*releases\/tag\/\([^[:space:]]*\).*/\1/' || true)"
      fi
      case "$tag" in bolt-v*) printf '%s' "$tag" ;; esac
      return ;;
    "") : ;;                       # no override: fall through to the manifest
    *) printf 'bolt-v%s' "$v"; return ;;
  esac
  if [ -f "$RUNTIME_DIR/pi-bolt.txt" ]; then
    ver="$(head -1 "$RUNTIME_DIR/pi-bolt.txt" | sed -n 's/^Pi-Bolt \([0-9][0-9.]*\).*/\1/p')"
    [ -n "$ver" ] && printf 'bolt-v%s' "$ver"
  fi
  return 0
}

# Platform key of the kit/runtime release assets (pi-bolt-kit-<platform>.tar
# .gz / pi-bolt-runtime-<platform>.tar.gz): libc matters (musl builds use
# their own assets), CPU variant / JIT does not (piBoltReleasePlatform keeps
# only the -musl suffix; BUN_AOT_CPU/BUN_AOT_JIT are compile-time env). Prints
# nothing on platforms without kit/runtime assets.
detect_platform() {
  local os arch plat
  if [ -n "${PI_BOLT_KIT_PLATFORM:-}" ]; then
    printf '%s' "$PI_BOLT_KIT_PLATFORM"
    return 0
  fi
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux)
      case "$arch" in
        x86_64) plat="linux-x64" ;;
        aarch64|arm64) plat="linux-arm64" ;;
        *) return 0 ;;
      esac ;;
    Darwin)
      case "$arch" in
        arm64) plat="darwin-arm64" ;;
        *) return 0 ;;
      esac ;;
    *) return 0 ;;
  esac
  if [ "$plat" = "linux-x64" ] && ldd --version 2>&1 | grep -qi musl; then
    plat="linux-x64-musl"
  fi
  printf '%s' "$plat"
}

# A cache entry is usable when it has the kit manifest + the bun executable
# the compile insists on ("no bun in ...").
cache_ready() {
  [ -f "$1/kit/kit.json" ] && [ -f "$1/runtime/bun" ]
}

# Download kit + runtime for TAG/PLATFORM, verify both against the release's
# SHA256SUMS, and publish CACHE_DIR atomically. Returns non-zero (after a
# warning) whenever that fails, so the caller falls back to a plain compile.
populate_cache() {
  echo "==> no kit/runtime cached for $TAG/$PLATFORM: downloading once (~53 MB)"
  echo "    caching it at $CACHE_DIR - later compiles of $TAG do no network"
  DL_TMP="$(mktemp -d)"
  if ! curl -fsSL --retry 3 -o "$DL_TMP/SHA256SUMS" \
    "$REPO_URL/releases/download/$TAG/SHA256SUMS"; then
    echo "warning: could not download the release SHA256SUMS for $TAG (offline?); falling back to the plain compile (it re-downloads the kit each run)" >&2
    return 1
  fi
  local asset expected actual
  for asset in "$KIT_ASSET" "$RT_ASSET"; do
    echo "==> downloading $asset"
    # --retry 3: transient network blips on the large transfers should not
    # fail the fetch (same as fetch-pi-bolt.sh).
    if ! curl -fL --progress-bar --retry 3 -o "$DL_TMP/$asset" \
      "$REPO_URL/releases/download/$TAG/$asset"; then
      echo "warning: could not download $asset; falling back to the plain compile" >&2
      return 1
    fi
    # `|| true`: under set -euo pipefail, an asset MISSING from SHA256SUMS
    # makes grep exit 1 and would kill the script before the friendly error
    # below could fire (same reason as in fetch-pi-bolt.sh).
    expected="$(grep " ${asset}$" "$DL_TMP/SHA256SUMS" | awk '{print $1}' | head -1 || true)"
    if [ -z "$expected" ]; then
      echo "warning: no SHA-256 found for $asset in the release's SHA256SUMS; falling back to the plain compile" >&2
      return 1
    fi
    actual="$(sha256_of "$DL_TMP/$asset")"
    if [ "$expected" != "$actual" ]; then
      echo "SHA-256 MISMATCH for $asset!" >&2
      echo "  expected: $expected" >&2
      echo "  actual:   $actual" >&2
      echo "falling back to the plain compile" >&2
      return 1
    fi
    echo "==> SHA-256 verified: $asset $actual"
  done

  # Traversal guard (same pattern as fetch-pi-bolt.sh section 4): refuse
  # archives whose entries contain absolute paths or ".." components.
  local t entries
  for t in "$KIT_ASSET" "$RT_ASSET"; do
    if ! entries="$(tar -tzf "$DL_TMP/$t")" ||
      printf '%s\n' "$entries" | grep -qE '^/|(^|/)\.\.(/|$)'; then
      echo "warning: refusing $t: unreadable, or it has an absolute path / '..' entry; falling back to the plain compile" >&2
      return 1
    fi
  done

  # Unpack + verify layout in a staging dir, then rename into place. Both
  # archives hold a single top-level dir (pi-bolt-kit-<platform>/ etc - what
  # pi-bolt's own unpacker assumes too); hoist it so the cache is plain
  # kit/... and runtime/... . A stale CORRUPT CACHE_DIR (only ever from
  # manual tampering: we publish atomically) is removed so it cannot block
  # the rename.
  local stage="$CACHE_DIR.tmp-$$" dest topdir
  rm -rf "$CACHE_DIR" "$stage"
  mkdir -p "$stage/kit" "$stage/runtime" || { echo "warning: cannot create $stage; falling back to the plain compile" >&2; return 1; }
  if ! tar -xzf "$DL_TMP/$KIT_ASSET" -C "$stage/kit" ||
    ! tar -xzf "$DL_TMP/$RT_ASSET" -C "$stage/runtime" ||
    ! cp "$DL_TMP/SHA256SUMS" "$stage/SHA256SUMS"; then
    echo "warning: could not unpack the kit/runtime archives; falling back to the plain compile" >&2
    rm -rf "$stage"
    return 1
  fi
  for dest in kit runtime; do
    topdir="$(cd "$stage/$dest" && ls -A | head -1)"
    if [ -n "$topdir" ] && [ -d "$stage/$dest/$topdir" ]; then
      if ! mv "$stage/$dest/$topdir" "$stage/$dest.top" ||
        ! rm -rf "$stage/$dest" || ! mv "$stage/$dest.top" "$stage/$dest"; then
        echo "warning: could not unpack the $dest archive layout; falling back to the plain compile" >&2
        rm -rf "$stage"
        return 1
      fi
    fi
  done
  if ! cache_ready "$stage"; then
    echo "warning: unexpected kit/runtime archive layout (need kit/kit.json + runtime/bun); falling back to the plain compile" >&2
    rm -rf "$stage"
    return 1
  fi
  if ! mv "$stage" "$CACHE_DIR" 2>/dev/null; then
    # A concurrent compile published its copy first: use it when valid.
    rm -rf "$stage"
    if ! cache_ready "$CACHE_DIR"; then
      echo "warning: could not publish the kit cache at $CACHE_DIR; falling back to the plain compile" >&2
      return 1
    fi
  fi
  # Keep the ~53 MB of archives out of the way; the trap still covers aborts.
  rm -rf "$DL_TMP"
  DL_TMP=""
  echo "==> kit/runtime cached at $CACHE_DIR"
  return 0
}

KIT_DIR=""
RT_DIR=""
if [ "${PI_BOLT_NO_CACHE:-}" = "1" ]; then
  echo "==> PI_BOLT_NO_CACHE=1: skipping the kit/runtime cache (plain compile: pi-bolt re-downloads its kit this run)"
elif ! mkdir -p "$BUILD_OUT"; then
  echo "warning: cannot create the build dir $BUILD_OUT; falling back to the plain compile path" >&2
else
  TAG="$(detect_tag)"
  PLATFORM="$(detect_platform)"
  if [ -z "$TAG" ] || [ -z "$PLATFORM" ]; then
    echo "warning: cannot determine this release's tag (pi-bolt.txt / PI_BOLT_VERSION) or a platform with kit assets; falling back to the plain compile (it re-downloads the kit each run)" >&2
  else
    CACHE_DIR="${PI_BOLT_KIT_CACHE:-$BUILD_HOME/kit-cache}/$TAG/$PLATFORM"
    KIT_ASSET="pi-bolt-kit-${PLATFORM}.tar.gz"
    RT_ASSET="pi-bolt-runtime-${PLATFORM}.tar.gz"
    if cache_ready "$CACHE_DIR"; then
      echo "==> compile kit + runtime for $TAG/$PLATFORM: from cache ($CACHE_DIR) - no network this compile"
    elif populate_cache && cache_ready "$CACHE_DIR"; then
      echo "==> compile kit + runtime for $TAG/$PLATFORM: downloaded once, verified, now cached"
    fi
    if cache_ready "$CACHE_DIR"; then
      RT_DIR="$CACHE_DIR/runtime"
      # The compile stages .pibolt-plugins INSIDE the kit folder (it mutates
      # it), so compile from a per-build copy: the cached kit stays pristine
      # and concurrent compiles cannot step on each other.
      mkdir -p "$BUILD_OUT/kit"
      if (cd "$CACHE_DIR/kit" && tar cf - .) | tar xf - -C "$BUILD_OUT/kit"; then
        KIT_DIR="$BUILD_OUT/kit"
      else
        echo "warning: could not copy the cached kit into $BUILD_OUT; falling back to the plain compile" >&2
        RT_DIR=""
        rm -rf "$BUILD_OUT/kit"
      fi
    fi
  fi
fi

# --- 2. Compile (outside the repo — see constraint 2 above) ---------------
# --out DIR: build the new executable into DIR, install nothing. Works with
# our vendored (non-installer) binary; a plain "pi-bolt compile" refuses to
# run outside an installation.
run_compile() {
  # $@: optional "--kit DIR --runtime DIR" (they must go together; pi-bolt
  # rejects one without the other).
  mkdir -p "$BUILD_OUT"
  PI_CODING_AGENT_DIR="$SCRATCH" "$STOCK" compile --out "$BUILD_OUT/pi-compiled" "$@"
}

echo "==> compiling extensions into Pi-Bolt"
echo "    farm:    $SCRATCH"
echo "    build:   $BUILD_OUT"
echo "    final:   $FINAL_OUT"

if [ -n "$KIT_DIR" ] && [ -n "$RT_DIR" ]; then
  if ! run_compile --kit "$KIT_DIR" --runtime "$RT_DIR"; then
    echo "warning: the compile failed with the cached kit/runtime (an old pi-bolt without --kit/--runtime? a kit that does not match this binary?); retrying with the plain compile (it may re-download the kit/runtime)" >&2
    rm -rf "$BUILD_OUT"
    run_compile
  fi
else
  run_compile
fi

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
