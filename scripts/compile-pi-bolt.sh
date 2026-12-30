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
#     PI_BOLT_VERSION       Release tag to fetch the kit/runtime for. Accepted
#                           shapes (validated; anything else is refused with a
#                           warning and falls back to the plain compile):
#                           "bolt-vX.Y.Z", "vX.Y.Z" or "X.Y.Z" — a leading v
#                           is normalized, so v1.4.9 and 1.4.9 both mean
#                           bolt-v1.4.9 — or "latest" (resolved via the GitHub
#                           API). Default: read from
#                           pi-bolt-runtime/pi-bolt.txt (zero network).
#     PI_BOLT_KIT_PLATFORM  Force the kit/runtime asset platform name
#                           (debug/test override of the auto-detected one).
#                           Must match ^[a-z0-9_-]+$ (e.g. linux-x64);
#                           anything else is refused with a warning and falls
#                           back to the plain compile.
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
#     atomically — including an EXTRACTED-SHA256SUMS record of every published
#     file, so a HIT can re-verify the tree it is about to EXECUTE before
#     trusting it (a mismatch warns and repopulates). The release tag comes
#     from pi-bolt-runtime/pi-bolt.txt (or PI_BOLT_VERSION), so a version bump
#     changes the cache key and invalidates the old entry automatically.
#   - The compile stages .pibolt-plugins INSIDE the kit folder it is given
#     (it mutates it), so the cached kit is never compiled from directly:
#     the script makes a per-build copy of the cached kit and passes that,
#     keeping the cache pristine. Concurrent compiles are NOT serialized (the
#     scratch farm and the kit COPY both sit outside the atomic publish): the
#     atomic mv guarantees the cache is never left half-written, but two
#     overlapping compiles can still make one of them fail loudly and fall
#     back to the plain compile — see docs/pi-bolt-experimental.md. A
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
# The repo path arrives via the REPO_PATH env var, NEVER interpolated into
# the JS source: a repo path containing an apostrophe (/home/jo/O'Brien/dev)
# used to SYNTAX-ERROR the node -p program — silently emptying PKGS, and a
# crafted path could have injected arbitrary JS.
PKGS="$(env REPO_PATH="$REPO/package.json" node -p '
  try {
    (JSON.parse(require("fs").readFileSync(process.env.REPO_PATH, "utf8"))
      .littleCoder?.packages ?? []).join(" ")
  } catch { "" }
')"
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
# sha256_of prints "<hex>"; SHA_RECORD/SHA_CHECK are the bulk record/verify
# commands used for EXTRACTED-SHA256SUMS.
if command -v sha256sum >/dev/null 2>&1; then
  SHA_RECORD=(sha256sum)
  SHA_CHECK=(sha256sum -c)
else
  SHA_RECORD=(shasum -a 256)
  SHA_CHECK=(shasum -a 256 -c)
fi
sha256_of() { "${SHA_RECORD[@]}" "$1" | awk '{print $1}'; }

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
    *)
      # Bare version — "1.4.9" or "v1.4.9" -> "bolt-v1.4.9". The leading v is
      # normalized HERE (not at the call sites), so v1.4.9 and 1.4.9 are the
      # same release URL and the same cache dir — no "bolt-vv1.4.9" ghosts.
      # Shape validation of the result happens in the caller.
      v="${v#[vV]}"
      printf 'bolt-v%s' "$v"; return
      ;;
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

# Record the SHA-256 of every file about to be published as a cache entry
# (paths RELATIVE to the entry dir, so the record survives the atomic mv).
# Called only after cache_ready passed on the stage, so the file list is
# non-empty by construction; an empty record is treated as a failure and
# refuses the publish.
write_extracted_checksums() {
  local dir="$1"
  (
    cd "$dir" || exit 1
    find kit runtime -type f -print0 | LC_ALL=C sort -z | xargs -0 "${SHA_RECORD[@]}"
  ) > "$dir/EXTRACTED-SHA256SUMS" 2>/dev/null
  [ -s "$dir/EXTRACTED-SHA256SUMS" ]
}

# Re-verify a cache entry against its published EXTRACTED-SHA256SUMS BEFORE
# anything cached is EXECUTED (a HIT's runtime/bun is executed by the
# compile). Offline and cheap (<1 s for ~50 MB). Non-zero when the record is
# missing (an entry from an older script — repopulate once) or when any
# published file changed since.
cache_checksums_ok() {
  local dir="$1"
  [ -s "$dir/EXTRACTED-SHA256SUMS" ] || return 1
  ( cd "$dir" && "${SHA_CHECK[@]}" EXTRACTED-SHA256SUMS ) >/dev/null 2>&1
}

# Symlink containment, used on the link-only staging pass and cache HITs: a
# symlink whose resolved target leaves DIR is refused (the compile COPIES and
# EXECUTES what it finds, so an
# escaping link is a read/write path outside the tree — e.g. a `.pibolt-plugins`
# link aimed at ~/.pi/agent/extensions would run code next startup). Links
# whose target stays inside DIR are ACCEPTED even when they are dangling or
# traverse `..`: the real pi-bolt kit ships npm-workspace links
# (tree/node_modules/@scope/pkg -> ../../packages/x) that are exactly that
# shape, and a same-tree `..` hop is harmless. `realpath -m --relative-base`
# canonicalizes the target against the dir without requiring it to exist
# (dangling links print . when contained, an absolute path when escaping);
# fall back to readlink+prefix math where realpath lacks those flags.
escaping_symlinks() {
  local dir="$1" link target resolved
  # Canonicalize the base once: find/links may reach it through a symlinked
  # tmpdir prefix (/var -> /private/var on macOS), which would otherwise
  # make every contained link look like it lives below a different base.
  if [ -n "$realpath_has_relbase" ]; then
    dir="$(realpath -- "$dir" 2>/dev/null || printf '%s' "$dir")"
  fi
  while IFS= read -r -d '' link; do
    target="$(readlink "$link" 2>/dev/null)" || continue
    resolved="$(realpath -m --relative-base="$dir" -- "$link" 2>/dev/null)" || resolved=""
    if [ -n "$realpath_has_relbase" ]; then
      # GNU realpath: below the base it prints a RELATIVE path (base itself
      # prints "."); anything not below the base comes back ABSOLUTE; a
      # failure prints nothing. Relative = contained; the rest is refused —
      # a link we cannot vet is not a link we execute.
      case "$resolved" in
        /* | "") return 0 ;;
        *) continue ;;
      esac
    fi
    # Fallback (BSD realpath): resolve the target against the link's own
    # directory, then fold the path lexically (segment walk — dangling
    # targets make filesystem-only answers impossible).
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
# Does this realpath support the containment flags? (BSD realpath does not.)
if realpath -m --relative-base=. -- . >/dev/null 2>&1; then
  realpath_has_relbase=1
else
  realpath_has_relbase=""
fi

# A cache entry is executable only when its regular-file checksums match and
# every link stays inside the entry and its individual kit/runtime roots.
# Check links before checksums so a tampered link cannot redirect a read
# through the cache record.
cache_usable() {
  cache_ready "$1" &&
    ! escaping_symlinks "$1" &&
    ! escaping_symlinks "$1/kit" &&
    ! escaping_symlinks "$1/runtime" &&
    cache_checksums_ok "$1"
}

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

# Extract only links into an empty archive destination. Since no member below
# a symlink was accepted, this pass cannot follow a link to write a child.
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

  # Traversal + member-type guard (hardened from the fetch-pi-bolt.sh
  # pattern, section 4): refuse archives with absolute or ".." MEMBER NAMES
  # and hardlink members. Symlink members are NOT blanket-refused: real
  # pi-bolt kits ship npm-workspace in-tree links
  # (node_modules/@scope/pkg -> ../../packages/x), so symlinks are extracted
  # alone into staging and vetted by CONTAINMENT before the complete archives
  # are unpacked. Members beneath symlinks are refused; in-tree links without
  # such children remain the archive's own business.
  # NO PIPE into grep here: `tar ... | grep -q` under pipefail let grep's
  # early exit SIGPIPE tar (rc 141) as soon as the listing exceeded the ~64 KB
  # pipe buffer — REAL kit listings are ~660 KB — and `if ! pipeline` read
  # that as CLEAN, inverting the guard exactly for the biggest archives. A
  # here-string feeds grep a string, so no writer can ever be SIGPIPE'd.
  # The name check runs against `tar -tzf` (NAMES ONLY): the verbose listing
  # embeds symlink targets after ' -> ', and legitimate '../../'-style
  # targets would trip the '..'-segment rule on the NAME guard otherwise.
  local t names vlist
  for t in "$KIT_ASSET" "$RT_ASSET"; do
    if ! names="$(LC_ALL=C tar -tzf "$DL_TMP/$t")" ||
      ! vlist="$(LC_ALL=C tar -tzvf "$DL_TMP/$t")" ||
      grep -qE '^/|(^|/)\.\.(/|$)' <<<"$names" ||
      grep -qE '^h' <<<"$vlist"; then
      echo "warning: refusing $t: unreadable, or it has an absolute path / '..' entry / hardlink member; falling back to the plain compile" >&2
      return 1
    fi
  done

  # The cache root holds the kit/runtime trees we publish — and from which a
  # HIT EXECUTES the cached bun — so create it owner-only.
  if [ ! -d "$CACHE_ROOT" ] && ! { mkdir -p "$CACHE_ROOT" && chmod 700 "$CACHE_ROOT"; }; then
    echo "warning: cannot create the kit cache root $CACHE_ROOT; falling back to the plain compile" >&2
    return 1
  fi

  # Unpack + verify layout in a staging dir, then rename into place. Both
  # archives hold a single top-level dir (pi-bolt-kit-<platform>/ etc - what
  # pi-bolt's own unpacker assumes too); hoist it so the cache is plain
  # kit/... and runtime/... . A stale CORRUPT CACHE_DIR (only ever from
  # manual tampering: we publish atomically) is removed so it cannot block
  # the rename.
  local stage="$CACHE_DIR.tmp-$$" dest topdir
  if ! rm -rf "$CACHE_DIR" "$stage"; then
    echo "warning: could not clear the kit cache staging paths; falling back to the plain compile" >&2
    return 1
  fi
  mkdir -p "$stage/kit" "$stage/runtime" || { echo "warning: cannot create $stage; falling back to the plain compile" >&2; return 1; }
  # Extract links alone first. The member validator rejects every child below
  # a symlink, so this pass cannot write through an escaping link. Validate
  # the resulting targets before unpacking either complete archive.
  for dest in kit runtime; do
    if [ "$dest" = "kit" ]; then t="$KIT_ASSET"; else t="$RT_ASSET"; fi
    if ! extract_archive_symlinks "$DL_TMP/$t" "$stage/$dest"; then
      echo "warning: refusing $t: invalid symlink/member layout; falling back to the plain compile" >&2
      rm -rf "$stage"
      return 1
    fi
  done
  if escaping_symlinks "$stage" || escaping_symlinks "$stage/kit" || escaping_symlinks "$stage/runtime"; then
    echo "warning: refusing the kit/runtime archives: an unpacked symlink resolves outside the unpacked tree; falling back to the plain compile" >&2
    rm -rf "$stage"
    return 1
  fi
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
  if escaping_symlinks "$stage" || escaping_symlinks "$stage/kit" || escaping_symlinks "$stage/runtime"; then
    echo "warning: refusing the kit/runtime archives: an unpacked symlink resolves outside the unpacked tree; falling back to the plain compile" >&2
    rm -rf "$stage"
    return 1
  fi
  if ! cache_ready "$stage"; then
    echo "warning: unexpected kit/runtime archive layout (need kit/kit.json + runtime/bun); falling back to the plain compile" >&2
    rm -rf "$stage"
    return 1
  fi
  if ! write_extracted_checksums "$stage"; then
    echo "warning: could not record the extracted-file checksums for the cache entry; falling back to the plain compile" >&2
    rm -rf "$stage"
    return 1
  fi
  if ! mv "$stage" "$CACHE_DIR" 2>/dev/null; then
    # A concurrent compile published its copy first: use it when valid.
    rm -rf "$stage"
    if ! cache_usable "$CACHE_DIR"; then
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
  elif ! [[ "$TAG" =~ ^bolt-v[A-Za-z0-9._+-]+$ ]] || ! [[ "$PLATFORM" =~ ^[a-z0-9_-]+$ ]]; then
    # TAG/PLATFORM build the release URL AND cache paths that populate_cache
    # DELETES and PUBLISHES (rm -rf + mv): a crafted PI_BOLT_VERSION or
    # PI_BOLT_KIT_PLATFORM ("x/../evil") must never become a filesystem
    # location. Implausible shapes are refused BEFORE any network use.
    echo "warning: implausible kit/runtime inputs (tag=$TAG platform=$PLATFORM): expected a bolt-vX.Y.Z release tag and a plain platform name like linux-x64; falling back to the plain compile" >&2
  else
    CACHE_ROOT="${PI_BOLT_KIT_CACHE:-$BUILD_HOME/kit-cache}"
    CACHE_DIR="$CACHE_ROOT/$TAG/$PLATFORM"
    KIT_ASSET="pi-bolt-kit-${PLATFORM}.tar.gz"
    RT_ASSET="pi-bolt-runtime-${PLATFORM}.tar.gz"
    if cache_usable "$CACHE_DIR"; then
      echo "==> compile kit + runtime for $TAG/$PLATFORM: from cache ($CACHE_DIR) - no network this compile"
    else
      if cache_ready "$CACHE_DIR"; then
        echo "warning: the cached kit/runtime at $CACHE_DIR no longer matches its published EXTRACTED-SHA256SUMS (tampered, corrupt, or an older entry without one); treating it as a cache MISS and re-verifying by re-download" >&2
      fi
      if populate_cache && cache_usable "$CACHE_DIR"; then
        echo "==> compile kit + runtime for $TAG/$PLATFORM: downloaded once, verified, now cached"
      fi
    fi
    # Consume the cache only when it is complete AND its published checksums
    # still match (the compile EXECUTES the cached bun; a tampered entry that
    # could not be repopulated offline must not be executed either).
    if cache_usable "$CACHE_DIR"; then
      RT_DIR="$CACHE_DIR/runtime"
      # The compile stages .pibolt-plugins INSIDE the kit folder (it mutates
      # it), so compile from a per-build copy: the cached kit stays pristine.
      # (Concurrent compiles are still NOT serialized — the shared scratch
      # farm can make one of them fail loudly into the plain fallback.)
      if ! rm -rf "$BUILD_OUT/kit" || ! mkdir -p "$BUILD_OUT/kit"; then
        echo "warning: could not create a fresh kit copy destination; falling back to the plain compile" >&2
        RT_DIR=""
      elif (cd "$CACHE_DIR/kit" && tar cf - .) | tar xf - -C "$BUILD_OUT/kit"; then
        KIT_DIR="$BUILD_OUT/kit"
      else
        echo "warning: could not copy the cached kit into $BUILD_OUT; falling back to the plain compile" >&2
        RT_DIR=""
        rm -rf "$BUILD_OUT/kit"
      fi
      if [ -n "$KIT_DIR" ] && escaping_symlinks "$KIT_DIR"; then
        echo "warning: refusing the copied kit: a symlink resolves outside the copied kit; falling back to the plain compile" >&2
        KIT_DIR=""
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
