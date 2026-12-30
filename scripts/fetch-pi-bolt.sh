#!/usr/bin/env bash
#
# fetch-pi-bolt.sh — download + verify the Pi-Bolt native binary into ./pi-bolt-runtime/
#
# This is the "vendoring" step for the experimental Pi-Bolt launcher
# (bin/little-coder-bolt.mjs). It is NOT part of the normal little-coder install
# (the Node build needs none of this); run it manually to test the bolt build.
#
#   Usage:
#     ./scripts/fetch-pi-bolt.sh                 # pinned release (bolt-v1.4.9), current platform
#     PI_BOLT_VERSION=latest ./scripts/fetch-pi-bolt.sh   # follow the newest release
#     PI_BOLT_VARIANT=baseline ./scripts/fetch-pi-bolt.sh   # no-AVX2 fallback
#
#   Environment:
#     PI_BOLT_VERSION      "bolt-v1.4.9" (default, PINNED for reproducible
#                         fetches) or "latest" to resolve the newest release
#                         via the GitHub API, or any other tag to pin one.
#     PI_BOLT_VARIANT      "auto" (default) or an explicit variant: baseline, jit,
#                         musl, musl-baseline, musl-jit. Asset names follow
#                         pi-bolt-<plat>[-<variant>].tar.gz (musl assets exist
#                         only for linux-x64). "auto" picks the baseline build
#                         when the CPU has no AVX2, and the musl build when the
#                         system libc is musl (linux-x64 only).
#     PI_BOLT_EXPECTED_SHA256  Optional out-of-band integrity pin: when set,
#                         the tarball's SHA-256 must also equal this value
#                         (in addition to, never instead of, the SHA256SUMS
#                         check) and it ALWAYS takes precedence over the
#                         git-recorded anchor for bolt-v1.4.9 (see section 3).
#
#   Integrity model: the SHA256SUMS check alone only proves the tarball
#   matches what the release account published - a compromised release
#   account could ship a malicious tarball AND matching sums and pass.
#   This script therefore carries git-recorded SHA-256 anchors for the
#   pinned bolt-v1.4.9 assets (recorded in-repo at pin time, so a
#   compromised release account would have to publish a tarball whose hash
#   differs from what WE recorded -> the fetch fails). We deliberately do
#   NOT verify SHA256SUMS.sig/.sshsig (the official installer does; kept
#   simple here), so an attacker who compromised the release account
#   pre-dating our recording would still pass; that residual risk is
#   accepted and documented.
#
# Output layout (the WHOLE official release payload is installed, so the
# binary finds the runtime assets it expects next to itself):
#   pi-bolt-runtime/pi             <- the native executable (launcher uses it)
#   pi-bolt-runtime/theme/         <- built-in themes (dark.json, light.json,
#                                     dracula, ...); the binary loads
#                                     <exeDir>/theme/<name>.json at startup
#                                     when settings request a theme by name
#   pi-bolt-runtime/assets/        <- bundled images
#   pi-bolt-runtime/export-html/   <- HTML export templates + vendor JS
#   pi-bolt-runtime/photon_rs_bg.wasm <- image-resize wasm module
#   pi-bolt-runtime/native/        <- native addon prebuilds
#   pi-bolt-runtime/pi-bolt.txt    <- release manifest (Pi-Bolt <ver>, <pi ver>, ...)
#   pi-bolt-runtime/package.json   <- version manifest the binary reads at
#                                     runtime (without it `pi --version`
#                                     reports the "0.0.0" placeholder instead
#                                     of the real pi version)
#
set -euo pipefail

REPO="https://github.com/opensec-git/Pi-Bolt"
API_REPO="https://api.github.com/repos/opensec-git/Pi-Bolt"
# Pinned by default so the vendored binary is reproducible across machines;
# set PI_BOLT_VERSION=latest to follow the newest release instead.
VERSION="${PI_BOLT_VERSION:-bolt-v1.4.9}"
VARIANT="${PI_BOLT_VARIANT:-auto}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/pi-bolt-runtime"
if [ -L "$DEST" ]; then
  echo "refusing to use ${DEST}: extraction destination is a symlink" >&2
  exit 1
fi
mkdir -p "$DEST"

echo "==> Pi-Bolt fetch: version=${VERSION} variant=${VARIANT} -> ${DEST}"

# --- 1. Resolve the release tag ------------------------------------------------
# For "latest": primary path is the GitHub API (its JSON reliably contains
# "tag_name": "bolt-v..."; the /releases/latest HTML page does not). Fallback
# is the Location: header of the /releases/latest redirect. A pinned
# PI_BOLT_VERSION bypasses resolution entirely.
resolve_tag() {
  if [ "$VERSION" = "latest" ]; then
    local tag=""
    tag="$(curl -fsSL -H "Accept: application/vnd.github+json" \
      "${API_REPO}/releases/latest" \
      | grep -oE '"tag_name":\s*"bolt-v[^"]+"' | head -1 | sed 's/.*"\(bolt-v[^"]*\)".*/\1/' || true)"
    if [ -z "$tag" ]; then
      tag="$(curl -fsSI "${REPO}/releases/latest" \
        | tr -d '\r' \
        | grep -i '^location:' | head -1 \
        | sed 's/.*releases\/tag\/\([^[:space:]]*\).*/\1/' || true)"
    fi
    case "$tag" in
      bolt-v*) : ;;
      *) tag="" ;;
    esac
    printf '%s' "$tag"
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
# musl auto-detection is linux-x64-only (no musl arm64 assets exist).
ASSET_BASE="pi-bolt-${PLAT}"
if [ "$VARIANT" = "auto" ]; then
  MUSL_SUFFIX=""
  if [ "$PLAT" = "linux-x64" ] && ldd --version 2>&1 | grep -qi musl; then
    MUSL_SUFFIX="-musl"
    echo "==> libc is musl; using the musl build"
  fi
  if [ "$PLAT" = "linux-x64" ] && ! grep -qw avx2 /proc/cpuinfo 2>/dev/null; then
    ASSET_BASE="pi-bolt-${PLAT}${MUSL_SUFFIX}-baseline"
    echo "==> CPU has no AVX2; using the baseline build"
  elif [ -n "$MUSL_SUFFIX" ]; then
    ASSET_BASE="pi-bolt-${PLAT}${MUSL_SUFFIX}"
  fi
else
  ASSET_BASE="pi-bolt-${PLAT}-${VARIANT}"
fi
TARBALL="${ASSET_BASE}.tar.gz"
URL="${REPO}/releases/download/${TAG}/${TARBALL}"

# --- 3. Download + verify SHA-256 ---------------------------------------------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Pick the checksum tool once: stock macOS has no sha256sum (it has shasum).
if command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1" | awk '{print $1}'; }
else
  sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
fi

# Git-recorded SHA-256 anchors for the pinned bolt-v1.4.9 assets. The values
# were recorded from the release's own SHA256SUMS at pin time (initial trust
# anchor) and are now trusted by git history; changing any of them requires
# a deliberate commit. Unknown filename (another release/variant) -> empty.
recorded_anchor() {
  case "$1" in
    pi-bolt-linux-x64.tar.gz)                echo "6dc3adbed32a866d8edd2c1cc2d6f6be64c6738663d93dc9467de8de9f4e3bb6" ;;
    pi-bolt-linux-x64-baseline.tar.gz)       echo "59bcb7bd6159f7867c1458aaf1302b29b217e56c94c91c24d86953fe1cb5f1b2" ;;
    pi-bolt-linux-x64-jit.tar.gz)            echo "a654285019604b266677ba4d8ceda3cd8907b97b17591c3c56899947a8b3772d" ;;
    pi-bolt-linux-x64-musl.tar.gz)           echo "4a210a5654ce25bf78a0098582eb53c30965ae12c6c96c6dd25dbf2bead084e3" ;;
    pi-bolt-linux-x64-musl-baseline.tar.gz)  echo "07e85c11939ab0786bbbed92db91c2726d7c8d63a755688fc24dd3980ddba1be" ;;
    pi-bolt-linux-x64-musl-jit.tar.gz)       echo "a67c51f242bf1e29f3fb4ccf396721d2b09f66177feda624542df2481647c7bd" ;;
    pi-bolt-linux-arm64.tar.gz)              echo "40a336b4bf8be69f141a6cf0831cd682f6831de7ca9edcd3a29344bd7a3638d8" ;;
    pi-bolt-linux-arm64-jit.tar.gz)          echo "d68bf1ace985eac71e3a14b8ddbd63272760aa844b04627374a832216007a0e7" ;;
    pi-bolt-darwin-arm64.tar.gz)             echo "104b50ab93f441a38894f29c66f9c1f61d501b3c61075b59c3c4111ae74a2806" ;;
    pi-bolt-darwin-arm64-jit.tar.gz)         echo "5c135ed3de53234cc32ab4edfa04fea9924ae219b2a9368caadb459e82632f0f" ;;
    *) echo "" ;;
  esac
}

echo "==> downloading ${TARBALL}"
# --retry 3: large payload (~240 MB); transient network blips should not
# fail the fetch (curl re-tries the transfer on transient errors).
curl -fL --progress-bar --retry 3 -o "$TMP/$TARBALL" "$URL"

echo "==> fetching SHA256SUMS for ${TAG}"
curl -fsSL -o "$TMP/SHA256SUMS" "${REPO}/releases/download/${TAG}/SHA256SUMS"

# `|| true`: under set -euo pipefail, a tarball line MISSING from
# SHA256SUMS makes grep exit 1 and would otherwise kill the script right
# here (zero diagnostics) before the friendly error below could fire.
EXPECTED="$(grep " ${TARBALL}$" "$TMP/SHA256SUMS" | awk '{print $1}' | head -1 || true)"
if [ -z "$EXPECTED" ]; then
  echo "no SHA-256 found for ${TARBALL} in the release's SHA256SUMS" >&2
  exit 1
fi
ACTUAL="$(sha256_of "$TMP/$TARBALL")"
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "SHA-256 MISMATCH!" >&2
  echo "  expected: $EXPECTED" >&2
  echo "  actual:   $ACTUAL" >&2
  exit 1
fi
echo "==> SHA-256 verified: $ACTUAL"

# Integrity pin: PI_BOLT_EXPECTED_SHA256 (when non-empty) ALWAYS overrides;
# otherwise the git-recorded anchor applies, but ONLY when the resolved tag
# is the pinned bolt-v1.4.9 release we recorded. Any other tag bypasses the
# anchor (the SHA256SUMS check above still applies either way).
PIN_VALUE=""
PIN_SOURCE=""
if [ -n "${PI_BOLT_EXPECTED_SHA256:-}" ]; then
  PIN_VALUE="$PI_BOLT_EXPECTED_SHA256"
  PIN_SOURCE="PI_BOLT_EXPECTED_SHA256"
elif [ "$TAG" = "bolt-v1.4.9" ]; then
  PIN_VALUE="$(recorded_anchor "$TARBALL")"
  PIN_SOURCE="git-recorded anchor for bolt-v1.4.9"
fi
if [ -n "$PIN_VALUE" ] && [ "$PIN_VALUE" != "$ACTUAL" ]; then
  echo "PIN MISMATCH!" >&2
  echo "  expected ($PIN_SOURCE): $PIN_VALUE" >&2
  echo "  actual:                 $ACTUAL" >&2
  exit 1
fi

# --- 4. Validate, stage, and publish into DEST/ -------------------------------
# Return success when any symlink below DIR resolves outside DIR. GNU
# realpath -m also handles dangling links; the BSD fallback folds the target
# lexically so a same-tree '..' hop is still accepted.
escaping_symlinks() {
  local dir="$1" link target resolved
  dir="$(cd "$dir" 2>/dev/null && pwd -P)" || return 0
  if [ -n "$realpath_has_relbase" ]; then
    dir="$(realpath -- "$dir" 2>/dev/null || printf '%s' "$dir")"
  fi
  while IFS= read -r -d '' link; do
    target="$(readlink "$link" 2>/dev/null)" || continue
    resolved="$(realpath -m --relative-base="$dir" -- "$link" 2>/dev/null)" || resolved=""
    if [ -n "$realpath_has_relbase" ]; then
      # GNU realpath prints a relative path for a contained target and an
      # absolute path for an escaping one. Refuse anything we cannot vet.
      case "$resolved" in
        /* | "") return 0 ;;
        *) continue ;;
      esac
    fi
    # Fallback for BSD realpath/readlink: resolve against the link's physical
    # parent and fold '.', '..', and repeated separators without requiring the
    # target to exist.
    local base seg
    base="$(cd "$(dirname "$link")" 2>/dev/null && pwd -P)" || return 0
    case "$target" in /*) resolved="$target" ;; *) resolved="$base/$target" ;; esac
    local -a _segs=() _out=()
    IFS=/ read -r -a _segs <<<"$resolved"
    for seg in "${_segs[@]}"; do
      case "$seg" in
        "" | .) ;;
        ..)
          if [ "${#_out[@]}" -gt 0 ]; then
            _out=("${_out[@]:0:${#_out[@]} - 1}")
          fi
          ;;
        *) _out+=("$seg") ;;
      esac
    done
    if [ "${#_out[@]}" -gt 0 ]; then
      resolved="$(IFS=/; printf '%s\n' "${_out[*]}")"
      resolved="/$resolved"
    else
      resolved="/"
    fi
    case "$resolved" in
      "$dir" | "$dir"/*) continue ;;
      *) return 0 ;;
    esac
  done < <(find "$dir" -type l -print0 2>/dev/null)
  return 1
}

# Canonicalize an existing path. The fallback is sufficient for the final pi
# check because pi has already been required to be a non-symlink regular file.
canonical_path() {
  local path="$1" parent
  if command -v realpath >/dev/null 2>&1; then
    realpath "$path"
  elif command -v readlink >/dev/null 2>&1 && readlink -f "$path" >/dev/null 2>&1; then
    readlink -f "$path"
  else
    parent="$(cd "$(dirname "$path")" 2>/dev/null && pwd -P)" || return 1
    printf '%s/%s\n' "$parent" "$(basename "$path")"
  fi
}

# Does this realpath support the containment flags? BSD realpath does not.
if realpath -m --relative-base=. -- . >/dev/null 2>&1; then
  realpath_has_relbase=1
else
  realpath_has_relbase=""
fi

# Pair the names-only and verbose tar listings by member order. Names come
# from the names-only listing (so spaces and tar's link-target formatting do
# not matter); the verbose listing supplies only member types. Mismatched or
# malformed listings are refused rather than risking an unvetted extraction.
archive_symlink_names() {
  local label="$1" name_count="$2"
  LC_ALL=C awk -v label="$label" -v name_count="$name_count" '
    function clean_name(path,    n, parts, stack, top, i, seg, out) {
      n = split(path, parts, "/")
      top = 0
      for (i = 1; i <= n; i++) {
        seg = parts[i]
        if (seg == "" || seg == ".") continue
        if (seg == "..") {
          if (top == 0) return "../"
          top--
        } else {
          top++
          stack[top] = seg
        }
      }
      out = ""
      for (i = 1; i <= top; i++)
        out = out (out == "" ? "" : "/") stack[i]
      return out
    }
    NR <= name_count {
      original[NR] = $0
      name = clean_name($0)
      if (name == "" || name == "../") {
        printf "%s: invalid member name: %s\n", label, $0 > "/dev/stderr"
        bad = 1
      }
      members[NR] = name
      next
    }
    {
      member = NR - name_count
      type = substr($0, 1, 1)
      name = members[member]
      original_name = original[member]
      if (name == "" || name == "../") next
      if (name in seen && (type == "l" || seen[name] == "l")) {
        printf "%s: duplicate member involving a symlink: %s\n", label, name > "/dev/stderr"
        bad = 1
        next
      }
      seen[name] = type
      if (type == "l") {
        if (index($0, " -> ") == 0) {
          printf "%s: malformed symlink listing: %s\n", label, $0 > "/dev/stderr"
          bad = 1
          next
        }
        if (original_name ~ /\/$/) {
          printf "%s: invalid symlink member: %s\n", label, original_name > "/dev/stderr"
          bad = 1
          next
        }
        symlinks[name] = 1
        link_names[++link_count] = original_name
      }
    }
    END {
      if (NR != 2 * name_count) {
        printf "%s: names and verbose tar listings differ in length\n", label > "/dev/stderr"
        bad = 1
      }
      # Check after reading the whole archive: a child may precede its link.
      for (i = 1; i <= name_count; i++) {
        name = members[i]
        if (name == "" || name == "../") continue
        rest = name
        while ((pos = index(rest, "/")) > 0) {
          ancestor = substr(rest, 1, pos - 1)
          if (ancestor in symlinks) {
            printf "%s: member beneath symlink: %s (through %s)\n", label, name, ancestor > "/dev/stderr"
            bad = 1
          }
          rest = substr(rest, pos + 1)
        }
      }
      if (bad) exit 1
      for (i = 1; i <= link_count; i++) print link_names[i]
    }
  '
}

# Extract only symlink members into an empty staging directory. No child
# member is extracted in this pass, and archive_symlink_names has rejected
# every member below a symlink. Thus even an escaping link cannot redirect a
# subsequent write outside the staging directory.
extract_archive_symlinks() {
  local archive="$1" dest="$2" names_list vlist names name name_count
  names_list="$(LC_ALL=C tar -tzf "$archive")" || return 1
  vlist="$(LC_ALL=C tar -tzvf "$archive")" || return 1
  name_count="$(printf '%s\n' "$names_list" | wc -l)" || return 1
  names="$(
    {
      printf '%s\n' "$names_list"
      printf '%s\n' "$vlist"
    } | archive_symlink_names "$archive" "$name_count"
  )" || return 1
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    tar -xzf "$archive" -C "$dest" -- "$name" || return 1
  done <<<"$names"
  return 0
}

# A pre-existing link in DEST must not be an ancestor of either the original
# or flattened member path. Exact link members are allowed: tar replaces the
# link itself, while strict descendants are the ones that follow it.
destination_symlink_collision() {
  local dest="$1" entries="$2" link rel entry
  while IFS= read -r -d '' link; do
    rel="${link#"$dest"/}"
    [ "$rel" != "$link" ] || continue
    while IFS= read -r entry; do
      case "$entry" in
        "$rel"/*)
          printf 'pre-existing symlink ancestor: %s\n' "$rel" >&2
          return 0
          ;;
      esac
    done < "$entries"
  done < <(find "$dest" -type l -print0 2>/dev/null)
  return 1
}

# Traversal guard: refuse tarballs whose entry list contains absolute paths
# or ".." path components (tar would happily write outside DEST otherwise).
ENTRIES="$(LC_ALL=C tar -tzf "$TMP/$TARBALL")"
if printf '%s\n' "$ENTRIES" | grep -E '^/|(^|/)\.\.(/|$)'; then
  echo "refusing to extract ${TARBALL}: entry with absolute path or '..' component:" >&2
  printf '%s\n' "$ENTRIES" | grep -E '^/|(^|/)\.\.(/|$)' >&2 || true
  exit 1
fi

# Member names alone say nothing about link types. Hardlinks are not needed
# by the release payload and are refused rather than trusting tar's target
# normalization; symlinks are extracted alone into staging and vetted before
# the complete archive is unpacked.
VLIST="$(LC_ALL=C tar -tzvf "$TMP/$TARBALL")"
if grep -q '^h' <<<"$VLIST"; then
  echo "refusing to extract ${TARBALL}: hardlink member:" >&2
  grep '^h' <<<"$VLIST" >&2 || true
  exit 1
fi

# Refuse escaping links already in DEST before any archive write. The
# collision check also covers links which would only be followed during the
# later flattening pass.
if [ -L "$DEST" ] || escaping_symlinks "$DEST"; then
  echo "refusing to extract ${TARBALL}: a pre-existing symlink target escapes DEST" >&2
  exit 1
fi
CHECK_ENTRIES="$TMP/destination-entries"
: > "$CHECK_ENTRIES"
while IFS= read -r entry; do
  entry="${entry#./}"
  [ -n "$entry" ] || continue
  printf '%s\n' "$entry" >> "$CHECK_ENTRIES"
  case "$entry" in
    */*)
      flat="${entry#*/}"
      [ -z "$flat" ] || printf '%s\n' "$flat" >> "$CHECK_ENTRIES"
      ;;
  esac
done <<<"$ENTRIES"
if destination_symlink_collision "$DEST" "$CHECK_ENTRIES"; then
  echo "refusing to extract ${TARBALL}: an archive member is beneath a pre-existing symlink in DEST" >&2
  exit 1
fi

# Unpack first into a fresh, symlink-free staging directory. Extract links
# alone, validate their targets, and only then unpack the complete archive.
# No archive member below a symlink reaches either pass.
EXTRACT="$TMP/extract"
mkdir -p "$EXTRACT"
if ! extract_archive_symlinks "$TMP/$TARBALL" "$EXTRACT"; then
  echo "refusing to extract ${TARBALL}: invalid symlink/member layout" >&2
  exit 1
fi
if escaping_symlinks "$EXTRACT"; then
  echo "refusing to extract ${TARBALL}: a symlink target escapes DEST (extraction staging directory)" >&2
  exit 1
fi
echo "==> extracting into ${EXTRACT}"
tar -xzf "$TMP/$TARBALL" -C "$EXTRACT"
if escaping_symlinks "$EXTRACT"; then
  echo "refusing to extract ${TARBALL}: a symlink target escapes DEST (extraction staging directory)" >&2
  exit 1
fi
# The tarball contains a single top-level dir named after the asset base
# (e.g. pi-bolt-linux-x64/ or pi-bolt-linux-x64-baseline/) holding "pi" plus
# the runtime assets the binary needs next to it (theme/, assets/
# export-html/, photon_rs_bg.wasm, native/, pi-start, docs, ...). Move the
# WHOLE dir's contents to ${DEST}/ so the launcher finds $DEST/pi AND the
# binary finds its sibling assets. (Copying only pi/pi-bolt.txt/package.json
# is not enough: with a settings.json theme, the binary loads
# <exeDir>/theme/dark.json at startup and fails loudly without it.)
SRC_DIR="$EXTRACT/${ASSET_BASE}"
if [ ! -e "$SRC_DIR/pi" ] && [ ! -L "$SRC_DIR/pi" ]; then
  # Fallback for unexpected layouts: the default plat dir name.
  SRC_DIR="$EXTRACT/pi-bolt-${PLAT}"
fi
if [ -e "$SRC_DIR/pi" ] || [ -L "$SRC_DIR/pi" ]; then
  if [ ! -d "$SRC_DIR" ] || [ -L "$SRC_DIR" ]; then
    echo "refusing to extract ${TARBALL}: top-level payload path is not a real directory" >&2
    exit 1
  fi
  # Copy everything (binary, manifests, theme/, assets/, ...) to DEST,
  # overwriting stale files from a previous fetch.
  (cd "$SRC_DIR" && tar cf - .) | (cd "$DEST" && tar xf -)
  rm -rf "$SRC_DIR"
else
  echo "expected top-level dir ${EXTRACT}/${ASSET_BASE}/ containing 'pi' (fallback: ${EXTRACT}/pi-bolt-${PLAT}/), but found neither - tarball layout may have changed" >&2
  exit 1
fi

# Flattening changes the meaning of relative symlink targets. Check both the
# executable itself and every link now that the payload is under DEST.
if [ ! -f "$DEST/pi" ] || [ -L "$DEST/pi" ]; then
  echo "refusing to install ${TARBALL}: DEST/pi is not a regular file (symlinks and other file types are forbidden)" >&2
  exit 1
fi
DEST_REAL="$(canonical_path "$DEST")" || {
  echo "refusing to install ${TARBALL}: could not canonicalize DEST" >&2
  exit 1
}
PI_REAL="$(canonical_path "$DEST/pi")" || {
  echo "refusing to install ${TARBALL}: could not canonicalize DEST/pi" >&2
  exit 1
}
case "$PI_REAL" in
  "$DEST_REAL"/*) ;;
  *)
    echo "refusing to install ${TARBALL}: DEST/pi real path escapes DEST: ${PI_REAL}" >&2
    exit 1
    ;;
esac
if escaping_symlinks "$DEST"; then
  echo "refusing to install ${TARBALL}: a flattened symlink target escapes DEST" >&2
  exit 1
fi
chmod +x "$DEST/pi"

# Keep the AOT build's sibling assets fresh (scripts/compile-pi-bolt.sh copies
# them once at build time; a re-fetch of a newer release must not leave
# pi-compiled/ on stale theme/asset files). The release payload also ships
# pi-start next to the binary - a runtime payload member the binary may use,
# so it gets re-synced too.
if [ -x "$DEST/pi-compiled/pi" ]; then
  for asset in theme assets export-html photon_rs_bg.wasm native pi-start; do
    if [ -e "$DEST/$asset" ]; then
      rm -rf "$DEST/pi-compiled/$asset"
      cp -r "$DEST/$asset" "$DEST/pi-compiled/$asset"
    fi
  done
fi

echo
echo "==> done. Pi-Bolt binary at: $DEST/pi"
"$DEST/pi" --version || true
echo
echo "Next:  node bin/little-coder-bolt.mjs     (the experimental bolt launcher;"
echo "       it finds $DEST/pi automatically as resolution candidate #3)"
echo "       dev override: LITTLE_CODER_DEV=1 LITTLE_CODER_BOLT_BINARY=$DEST/pi node bin/little-coder-bolt.mjs"
