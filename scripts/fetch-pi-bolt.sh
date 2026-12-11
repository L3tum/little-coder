#!/usr/bin/env bash
#
# fetch-pi-bolt.sh — download + verify the Pi-Bolt native binary into ./pi-bolt-runtime/
#
# This is the "vendoring" step for the experimental Pi-Bolt launcher
# (bin/little-coder-bolt.mjs). It is NOT part of the normal little-coder install
# (the Node build needs none of this); run it manually to test the bolt build.
#
#   Usage:
#     ./scripts/fetch-pi-bolt.sh                 # latest release, current platform
#     PI_BOLT_VERSION=bolt-v1.4.1 ./scripts/fetch-pi-bolt.sh
#     PI_BOLT_VARIANT=x64-baseline ./scripts/fetch-pi-bolt.sh   # no-AVX2 fallback
#
# Output layout (matches the official release asset layout):
#   pi-bolt-runtime/pi          <- the native executable (what the launcher uses)
#   pi-bolt-runtime/pi-bolt.txt <- release manifest (Pi-Bolt <ver>, <pi ver>, ...)
#
set -euo pipefail

REPO="https://github.com/opensec-git/Pi-Bolt"
VERSION="${PI_BOLT_VERSION:-latest}"
VARIANT="${PI_BOLT_VARIANT:-auto}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/pi-bolt-runtime"
mkdir -p "$DEST"

echo "==> Pi-Bolt fetch: version=${VERSION} variant=${VARIANT} -> ${DEST}"

# --- 1. Resolve the release tag ------------------------------------------------
resolve_tag() {
  if [ "$VERSION" = "latest" ]; then
    curl -fsSL "${REPO}/releases/latest" \
      | grep -oE '"tag_name":\s*"bolt-v[^"]+"' | head -1 | sed 's/.*"\(bolt-v[^"]*\)".*/\1/'
  else
    echo "$VERSION"
  fi
}
TAG="$(resolve_tag)"
[ -n "$TAG" ] || { echo "could not resolve a Pi-Bolt release tag" >&2; exit 1; }
echo "==> release tag: ${TAG}"

# --- 2. Pick the asset for this platform --------------------------------------
OS="$(uname -s)"          # Linux / Darwin
ARCH="$(uname -m)"        # x86_64 / arm64 / aarch64
if [ "$OS" = "Linux" ]; then
  case "$ARCH" in
    x86_64)  PLAT="linux-x64" ;;
    aarch64|arm64) PLAT="linux-arm64" ;;
    *) echo "unsupported arch on Linux: $ARCH" >&2; exit 1 ;;
  esac
elif [ "$OS" = "Darwin" ]; then
  case "$ARCH" in
    arm64) PLAT="darwin-arm64" ;;
    *) echo "Pi-Bolt macOS only supports Apple silicon (arm64); got $ARCH" >&2; exit 1 ;;
  esac
else
  echo "unsupported OS: $OS (Windows: use install.ps1 from the release page)" >&2
  exit 1
fi

# Default variant: on x64 Linux, "x64" (AVX2) or "x64-baseline" if the CPU has no AVX2.
ASSET_BASE="pi-bolt-${PLAT}"
if [ "$VARIANT" = "auto" ]; then
  if [ "$PLAT" = "linux-x64" ] && ! grep -qw avx2 /proc/cpuinfo 2>/dev/null; then
    ASSET_BASE="pi-bolt-${PLAT}-baseline"
    echo "==> CPU has no AVX2; using the baseline build"
  fi
else
  ASSET_BASE="pi-bolt-${PLAT}-${VARIANT}"
fi
TARBALL="${ASSET_BASE}.tar.gz"
URL="${REPO}/releases/download/${TAG}/${TARBALL}"

# --- 3. Download + verify SHA-256 ---------------------------------------------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "==> downloading ${TARBALL}"
curl -fL --progress-bar -o "$TMP/$TARBALL" "$URL"

echo "==> fetching SHA256SUMS for ${TAG}"
curl -fsSL -o "$TMP/SHA256SUMS" "${REPO}/releases/download/${TAG}/SHA256SUMS"

EXPECTED="$(grep " ${TARBALL}$" "$TMP/SHA256SUMS" | awk '{print $1}' | head -1)"
if [ -z "$EXPECTED" ]; then
  echo "no SHA-256 found for ${TARBALL} in the release's SHA256SUMS" >&2
  exit 1
fi
ACTUAL="$(cd "$TMP" && sha256sum "$TARBALL" | awk '{print $1}')"
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "SHA-256 MISMATCH!" >&2
  echo "  expected: $EXPECTED" >&2
  echo "  actual:   $ACTUAL" >&2
  exit 1
fi
echo "==> SHA-256 verified: $ACTUAL"

# --- 4. Extract into DEST/ ----------------------------------------------------
echo "==> extracting into ${DEST}"
tar -xzf "$TMP/$TARBALL" -C "$DEST"
# The tarball contains a single top-level dir "pi-bolt-<plat>/pi" (plus pi-bolt.txt).
# Flatten the executable to ${DEST}/pi so the launcher finds it.
SRC_DIR="$DEST/pi-bolt-${PLAT}"
if [ -d "$SRC_DIR" ]; then
  [ -f "$SRC_DIR/pi" ] || SRC_DIR="$DEST/${ASSET_BASE}"
  if [ -f "$SRC_DIR/pi" ]; then
    cp -f "$SRC_DIR/pi" "$DEST/pi"
    [ -f "$SRC_DIR/pi-bolt.txt" ] && cp -f "$SRC_DIR/pi-bolt.txt" "$DEST/pi-bolt.txt" || true
    # Remove the extracted plat dir to avoid leaving 240MB of duplicate binary.
    rm -rf "$SRC_DIR"
  else
    echo "expected executable at ${SRC_DIR}/pi but it is not there" >&2
    exit 1
  fi
fi
chmod +x "$DEST/pi"

echo
echo "==> done. Pi-Bolt binary at: $DEST/pi"
"$DEST/pi" --version || true
echo
echo "Next:  ./bin/little-coder-bolt.mjs     (the experimental bolt launcher)"
echo "       or: LITTLE_CODER_BOLT_BINARY=$DEST/pi node bin/little-coder-bolt.mjs"
