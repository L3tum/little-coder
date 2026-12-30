# Experimental: running little-coder on Pi-Bolt (native runtime)

> **Status: EXPERIMENTAL and UNSUPPORTED for production.** This branch is a
> proof-of-concept for running little-coder's agent stack on
> [Pi-Bolt](https://github.com/opensec-git/Pi-Bolt) — Pi compiled ahead-of-time
> to a single native executable — instead of the bundled Node +
> `@earendil-works/pi-coding-agent` JS runtime. Bolt remains unsupported until
> the native child-tracking, heap-cap, and bundled-pi-version gaps below are
> closed. The shared default agent directory and the shared little-coder update phase are
> implemented; do not treat Bolt as a drop-in Node replacement yet.

## Architecture #5: runtime isolation and contract

The Node launcher and Bolt both default to `~/.pi/agent`, and the Bolt launcher
exports that resolved path as `PI_CODING_AGENT_DIR` to the native child. Settings
and sessions are therefore shared by default, matching regular Pi behavior.
An explicitly supplied `PI_CODING_AGENT_DIR` always wins (including its `~`
expansion); callers that want isolation must provide a Bolt-specific path.

Both launchers honor an explicit `PI_CODING_AGENT_DIR`; both export their
resolved shared default to their native children. Both launchers use `runLauncherUpdateCheck` for the
little-coder update phase, including cache-only launch timing and
`--no-update-check` handling. The
cross-runtime contract suite (`bin/pi-bolt-runtime-contract.test.mjs`) pins the
remaining native boundaries: Node preloads child tracking and applies the V8
heap cap, Bolt does not; Node and Bolt stamp their own pi versions; update
notices match; and default/explicit state-directory behavior is enforced.

## Why this exists

little-coder's current runtime is Node + the pi coding-agent npm package,
launched by `bin/little-coder.mjs`:

```
node --max-old-space-size=N --import <preload> <piEntry> <piArgs>
```

Pi-Bolt ("Pi, compiled ahead of time to one native executable") claims
~10× faster startup, ~7× less CPU and ~4.5× less memory than Pi on Node. This
branch evaluates whether little-coder's extension stack runs under it.

One nuance on the usual "no Node.js required" framing: the Pi-Bolt **binary**
needs no Node.js — it bundles its own JS runtime + the pi coding-agent CLI —
but the little-coder launcher itself (`bin/little-coder-bolt.mjs`) still runs
on Node. Bolt removes Node from the pi agent process, not from the launch
path.

## What changed on this branch

| File                           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bin/little-coder-bolt.mjs`    | New launcher that spawns the **native** Pi-Bolt binary instead of `node <piEntry>`. Replicates the Node launcher's AGENTS.md base prompt, cwd AGENTS.md append, full extension set, `quietStartup`/`lastChangelogVersion` settings stamps (now manifest-first — Known gap 7), the `footer.mode` stamp into `<agentDir>/extensions/pi-better-openai.json`, and signal forwarding, plus the shared little-coder update phase. Bolt defaults to the same `~/.pi/agent` state directory as Node while honoring an explicit `PI_CODING_AGENT_DIR`; the remaining native divergences are enumerated under Known gaps. Also: `LITTLE_CODER_BOLT_BINARY` is dev-gated behind `LITTLE_CODER_DEV=1` (mirroring `LITTLE_CODER_PI_ENTRY` in the Node launcher — same threat class: it points the launcher at an arbitrary executable that becomes the long-lived child), with fail-closed validation when honored (a missing path or a non-regular file is a hard error, never a silent fall-through to another binary); emits the `little-coder launch timing:` stderr line under `LITTLE_CODER_TIMING=1`; deliberately does not export `LITTLE_CODER_MAX_OLD_SPACE_MB` (no V8 — Known gap 8). Prefers `pi-bolt-runtime/pi-compiled/pi` (the AOT build from `scripts/compile-pi-bolt.sh`) over the stock binary when both release versions match — see “Compiled build” below.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `scripts/compile-pi-bolt.sh`   | Optional AOT step: bakes little-coder's bundled extensions (`.pi/extensions/*` plus the npm-package extensions from `littleCoder.packages`) into a new Pi-Bolt executable at `pi-bolt-runtime/pi-compiled/`, so they run as machine code instead of being transpiled by jiti at every start. Compiles from a symlink farm over the repo (scratch dir removed on exit); a compile needs the release's runtime + compile kit (~53 MB), which pi-bolt would otherwise re-download **every run** (our vendored binary has no "installation" to keep its cache) — the script instead keeps a persistent cache at `$PI_BOLT_KIT_CACHE` (default `$PI_BOLT_BUILD_HOME/kit-cache/<release-tag>/<platform>/`): a cache MISS downloads the kit + runtime once, SHA-256-verified against the release's SHA256SUMS (same machinery as the fetch script) behind a tar member guard (absolute/`..` names AND symlink/hardlink member TYPES refused before extraction), and a HIT compiles offline by passing `--kit`/`--runtime` after re-verifying the cached tree against its published `EXTRACTED-SHA256SUMS` (mismatch ⇒ warn + re-download; a tampered entry is never executed). A version bump changes the cache key and invalidates automatically; anything that can't provide the cache (offline MISS, unknown platform/tag, SHA mismatch) or that the installed pi-bolt rejects falls back to the old plain (re-downloading) compile with a warning. `PI_BOLT_NO_CACHE=1` forces the old behavior. See “Compiled build” below.                                                                                                                                                                                                                                                                |
| `scripts/fetch-pi-bolt.sh`     | Downloads + SHA-256-verifies the Pi-Bolt release into `./pi-bolt-runtime/`, installing the **whole release payload** (the `pi` executable plus the runtime assets the binary expects next to it: `theme/`, `assets/`, `export-html/`, `photon_rs_bg.wasm`, `native/`, `pi-start`, manifests — see the 2026-12-16 addendum under Verified). Defaults to the PINNED `bolt-v1.4.9` tag; `PI_BOLT_VERSION=latest` resolves the newest tag via the GitHub API (fallback: the `/releases/latest` redirect target); supports the `baseline`/`jit`/`musl` variant family via `PI_BOLT_VARIANT` (musl auto-detected on linux-x64) and an optional `PI_BOLT_EXPECTED_SHA256` integrity pin. Integrity model: the release's own `SHA256SUMS` is still fetched and checked first (as before), **and** the script now carries git-recorded SHA-256 anchors for the pinned `bolt-v1.4.9` assets — embedded in the script, recorded from the release's SHA256SUMS at pin time, tracked in git — so a compromised release account would have to publish a tarball whose hash differs from the values we recorded → the fetch fails. `PI_BOLT_EXPECTED_SHA256` remains an optional out-of-band override and takes precedence over the recorded anchor. The residual is accepted and documented: these recorded anchors are an initial trust anchor (bootstrap trust) — an attacker who had compromised the release account before we recorded the hashes would still pass, and `SHA256SUMS.sig`/`.sshsig` are deliberately not verified here (the official installer does). Also: the large download is retried (`curl --retry 3`), and a re-fetch re-syncs the sibling assets (incl. `pi-start`) into `pi-compiled/`. Manual/vendor step only; not part of the normal install; POSIX-only (Known gap 9). |
| `docs/pi-bolt-experimental.md` | This document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The Node runtime remains the default. Its pi argv, subprocess preload, and
heap-cap behavior are unchanged; the shared update helper and explicit agent
directory forwarding are common launcher policy, not a change to the Node pi
runtime itself.

## How to try it

```bash
# 1. Get the Pi-Bolt binary (downloads into pi-bolt-runtime/, SHA-256 verified):
./scripts/fetch-pi-bolt.sh
#    The default is PINNED to bolt-v1.4.9 (reproducible fetches). Follow the
#    newest release instead with:
#      PI_BOLT_VERSION=latest ./scripts/fetch-pi-bolt.sh
#    (or pin any other tag: PI_BOLT_VERSION=bolt-vX.Y.Z ...)
#    Variant: the no-AVX2 fallback build is `baseline` (the old example value
#    `x64-baseline` produced a 404 against the real release assets):
#      PI_BOLT_VARIANT=baseline ./scripts/fetch-pi-bolt.sh
#    Optional integrity pin (in addition to, never instead of, SHA256SUMS):
#      PI_BOLT_EXPECTED_SHA256=<hex> ./scripts/fetch-pi-bolt.sh
#    … or point at an existing binary (e.g. the install.ps1 result):
#    export LITTLE_CODER_DEV=1
#    export LITTLE_CODER_BOLT_BINARY=/path/to/pi
#    (LITTLE_CODER_BOLT_BINARY is a test/debug hook — same treatment as
#    LITTLE_CODER_PI_ENTRY in the Node launcher, so it takes effect only
#    with LITTLE_CODER_DEV=1; scripts/fetch-pi-bolt.sh above is the
#    self-contained path that installs the binary where the launcher
#    finds it automatically — resolution candidate #3.)
#
#    Optional: bake the bundled extensions into the binary (AOT machine code;
#    the kit + runtime it needs are downloaded once and cached, so later
#    compiles of the same release need no network). Afterwards the launcher
#    prefers the compiled build automatically:
#      ./scripts/compile-pi-bolt.sh

# 2. Launch little-coder under bolt:
node bin/little-coder-bolt.mjs              # interactive
node bin/little-coder-bolt.mjs --print "hi" # non-interactive smoke test
```

The launcher finds the binary in this order:

1. `LITTLE_CODER_BOLT_BINARY` — only takes effect with `LITTLE_CODER_DEV=1`
   (a test/debug hook; same treatment as `LITTLE_CODER_PI_ENTRY` in the Node
   launcher — a stray value without the dev flag is ignored with a warning
   and the normal lookup proceeds). When honored: validated fail-closed — a
   missing path or a non-regular file is a hard error, never a silent
   fall-through to another binary.
2. `<repo>/pi-bolt-runtime/pi-compiled/pi` — the output of
   `scripts/compile-pi-bolt.sh` (extensions baked in as machine code); used
   only when its release version (its `pi-bolt.txt` manifest) matches the
   vendored stock binary's, so a compile of an older release can't shadow a
   newer fetch. A mismatch prints a one-line note and uses the stock binary.
3. `<repo>/pi-bolt-runtime/pi` — the output of `scripts/fetch-pi-bolt.sh`.
4. `pi-bolt` on PATH — the official installer layout (builds at
   `~/.pi-bolt/pi-bolt-<plat>[-variant]/pi` plus a `pi-bolt` symlink in
   `~/.local/bin`).

## Compiled build (optional AOT step)

`./scripts/compile-pi-bolt.sh` runs `pi-bolt compile --out` against a scratch
agent directory that symlinks every `.pi/extensions/*` folder (including the
`_shared/` support folder) and every `littleCoder.packages` npm extension into
`<agentDir>/extensions/`. The result is a new executable in which those
extensions are bundled, type-stripped and AOT-compiled to machine code:
`pi-bolt-runtime/pi-compiled/pi` (~309 MB vs the stock ~244 MB).

A compile needs the release's compile kit (`pi-bolt-kit-<platform>.tar.gz`,
~9 MB) and bun runtime (`pi-bolt-runtime-<platform>.tar.gz`, ~44 MB). Because
the vendored (non-installer) binary has no installation cache, the script
keeps its own at `kit-cache/<release-tag>/<platform>/` under
`$PI_BOLT_KIT_CACHE` (default `$PI_BOLT_BUILD_HOME`): first compile per
release downloads + SHA-256-verifies both and caches them unpacked (behind a
tar member guard — absolute/`..` member NAMES and hardlink members are refused
outright; symlink members are vetted post-extract by CONTAINMENT, since the
real kit ships npm-workspace links like `node_modules/@s/pkg ->
../../packages/x` that must stay inside the unpacked tree — and an
`EXTRACTED-SHA256SUMS` record published for HIT-time re-verification, under a
mode-700 cache root); later
compiles of the same tag pass them via `--kit`/`--runtime` and do **zero
network** (the run prints `from cache`) — but first re-verify the cached tree
against that record (offline, <1 s); a mismatch — same-user tampering,
corruption, or an entry from an older script — warns and re-populates by
re-download, and a tampered entry is never EXECUTED (the compile runs the
cached bun), so even a failed re-population (offline) just falls back to the
plain compile. `PI_BOLT_VERSION` (accepts `bolt-vX.Y.Z`, `vX.Y.Z`, `X.Y.Z` — a
leading `v` is normalized — or `latest`) and `PI_BOLT_KIT_PLATFORM`
(`^[a-z0-9_-]+$`) are shape-validated before any network use or cache path is
built, so a crafted value can never become a filesystem location the script
deletes into. The tag comes from
`pi-bolt-runtime/pi-bolt.txt` (or `PI_BOLT_VERSION`), so a version bump
re-downloads exactly once. Pairing caveat for `PI_BOLT_VERSION=latest`: the kit
then tracks GitHub's NEWEST release while the compile is driven by the vendored
binary's pinned version, so if `latest` moves ahead of the binary the cached
compile can fail on the mismatch — which is exactly what the plain-compile
fallback absorbs (loud warning, correct result, one re-download). `PI_BOLT_NO_CACHE=1` restores the old
re-downloads-every-run behavior; every cache problem (offline MISS, SHA
mismatch, refused archive, an old pi-bolt without the flags) degrades to that
same plain compile with a warning instead of failing the build. Concurrent
compiles are NOT serialized: the atomic publish keeps the cache itself from
ever being half-written, but two overlapping compiles share the scratch farm
and can make one of them fail loudly into the plain-compile fallback.

Measured on this host (Pi-Bolt 1.4.9 / pi 1.10.0, linux-x64; extension-load
section of the `PI_TIMING` startup report; full launcher, full extension set):

| Scenario                             | Extension load |
| ------------------------------------ | -------------- |
| Stock binary, cold (fresh agent dir) | ~6335 ms       |
| Stock binary, warm (jiti cache warm) | ~402 ms        |
| **Compiled build, cold**             | **~430 ms**    |
| **Compiled build, warm**             | **~127 ms**    |

Two notes:

- **52 of the 53 extensions run as machine code.**
  `@plannotator/pi-extension` is the one exception: it dynamically
  `import()`s the optional (not installed) `@plannotator/webtui/*` packages,
  which the bundler cannot include, so the compiler leaves that extension to
  load from its files at runtime ("left to run time, as loaded from its
  files") — exactly as the stock binary does today.
- **Re-run after changing extensions.** "Compiled in" is fingerprinted by
  the source files (size + mtime). Edit an extension and the binary
  transparently loads just that one from its files again (with a warning) —
  correct, but slower — until you re-run `./scripts/compile-pi-bolt.sh`.

The launcher's preference for the compiled build is version-guarded (see the
binary-resolution list above); with no compiled build present the launcher
behaves exactly as before.

## Verified (on this branch, linux-x64, Pi-Bolt 1.4.9 / pi 1.10.0)

- **Full extension stack loads.** The bolt binary was launched with little-coder's
  entire generated extension set (52 `--extension` flags ≈ 110 args) plus the
  `AGENTS.md` base system prompt. Result: clean boot, no load errors, and a
  little-coder extension registering keybindings on init
  (`[powerline-footer] Shortcut conflict …`) — proof the extensions executed.
- **Startup (stock binary).** Cold `--print` run with the full extension set
  and a fresh agent dir (cold jiti cache): **~6.3 s** extension load on this
  host (the jiti cache under `<agentDir>/cache/jiti` makes subsequent starts
  ~0.4 s). Node pays more than that: it must start a V8 isolate + import the
  pi bundle + eval every extension.
- **Flags.** Bolt's CLI exposes every flag the Node launcher uses:
  `--system-prompt`, `--append-system-prompt`, `--extension`,
  `--no-context-files`, `--no-extensions`, `--print`, `--model`.
- **Subagents.** The subagent runner (`resolvePiSpawn()`) already handles a
  non-Node `process.execPath`: under bolt it spawns `<boltBinary> <piArgs>`
  with no prefix and correctly _skips_ the Node-only heap cap. Subagent
  dispatch under bolt was verified end-to-end in a separate session.

**Addendum (2026-12-14).** Re-verified against the current release,
**bolt-v1.4.9**, which bundles **Pi 1.10.0** (the 1.9.0 in the section header
is what bolt-v1.4.1 bundled — the build this branch was first verified
against):

- `pi --version` on the default linux-x64 build prints
  `1.10.0 (Pi-Bolt 1.4.9, linux-x64, JIT off)` (verified live, full
  release layout). The binary resolves that version at runtime from a
  SIBLING `package.json` in its own directory: in any layout missing that
  file — including, before this fix round, the fetch script's own
  `pi-bolt-runtime/` output layout — `pi --version` reports the `0.0.0`
  placeholder instead (verified live for both the default and the baseline
  build from a bare directory). That placeholder is exactly what the
  launcher's stamp fix refuses to write (Known gap 7). The fetch script now
  copies `package.json` next to `pi` + `pi-bolt.txt` so the vendored layout
  reports the true version too.
- The fetch script's `latest` resolution (GitHub API + redirect fallback),
  baseline tarball layout, SHA-256SUMS check, the git-recorded anchor for the
  pinned `bolt-v1.4.9` assets (an initial trust anchor — an attacker who
  compromised the release account before we recorded the hashes would still
  pass; `SHA256SUMS.sig`/`.sshsig` are deliberately not verified here, unlike
  the official installer), `PI_BOLT_EXPECTED_SHA256` (still an out-of-band
  override that takes precedence over the anchor), pi-compiled/ re-sync on a
  re-fetch (now incl. `pi-start`), and tar-traversal guard paths were
  re-verified end-to-end with a mock-curl harness
  (`scripts/fetch-pi-bolt.test.mjs` — hermetic, 15/15 tests passing). The new
  compile-script suite (`scripts/compile-pi-bolt.test.mjs`) passes 5/5:
  missing-stock guard, launcher output contract, symlink farm, destructive
  start, sibling-asset copy.
- The launcher's stamp semantics (manifest-first read, probe-only-when-a-stamp
  write would need a value, never-stamp `0.0.0`, `footer.mode` write) were
  re-verified with stub binaries.
- `bin/little-coder-bolt.test.mjs` no longer renames the vendored runtime aside.
  It runs a **copy** of `bin/` inside a throwaway package root, so the launcher's
  `<pkgRoot>/pi-bolt-runtime/...` candidates resolve under the temp dir and the
  checkout is only ever read. Its `afterAll` compares the real runtime's listing
  and per-entry sizes against the values captured at start and fails the file if
  they moved, then adopts back any `pi-bolt-runtime.test-aside-*` a pre-fix run
  stranded (only when `pi-bolt-runtime/` is missing — if both exist it reports
  instead of guessing). Checked by SIGKILLing the suite three times mid-run:
  runtime byte-identical, nothing stranded, launcher still boots.
- The items that were still unverified at the time of writing — a full
  interactive session under bolt (model/auth), subagent dispatch under
  bolt, the abort→kill runtime behavior under bolt (the 30-min stuck-tool
  kill, Known gap 1), and the fetch script + launcher on macOS (darwin-arm64)
  — have since been verified in a separate session.

**Addendum (2026-12-16).** Runtime asset layout + input-latency findings:

- **The release tarball ships runtime assets the binary needs next to
  itself**, and the fetch script was dropping them. The official
  `pi-bolt-linux-x64.tar.gz` payload contains, besides `pi`/
  `pi-bolt.txt`/`package.json`: `theme/` (16 built-in theme JSONs incl.
  `dark.json`), `assets/`, `export-html/`, `photon_rs_bg.wasm`, `native/`
  (addon prebuilds), `pi-start`, `docs/`, `examples/`. In Bun-binary mode
  the binary resolves built-in themes as `<exeDir>/theme/<name>.json`.
  When `~/.pi/agent/settings.json` carries `"theme": "dark"` (the case on
  this machine), every bolt start with the old 3-file-only layout failed
  with `Error: Failed to load theme "dark": ENOENT ... Fell back to the
system theme.` and left the input box in a broken state on resume. The
  fetch script now installs the WHOLE release payload into
  `pi-bolt-runtime/` (verified live: with the real agent dir the banner is
  gone and `initTheme` loads `dark.json` in ~0–1 ms). `scripts/
compile-pi-bolt.sh` now copies the sibling assets into
  `pi-bolt-runtime/pi-compiled/` too (that AOT binary's exeDir is its own
  directory), and the fetch script re-syncs them there on re-fetch.
- **Input-latency A/B (pty keystroke harness).** Keystroke-to-screen
  latency was measured by spawning each binary under a pty and timing the
  first output byte after each keypress: stock JIT-off binary (bare),
  stock binary with the full little-coder launcher (52 extensions), and the
  AOT `pi-compiled/pi` binary with `--continue` over a 3.8 MB session —
  **median ≈ 1 ms in all cases**. The reported ~500 ms typing delay could
  not be reproduced; the prime suspect is the theme-failure path above
  (broken input-box state on the very runs where the user noticed it).
  If it persists after the theme fix, next suspects are the user's
  terminal/tmux layer, not the binary.
- **The release also ships a JIT-enabled variant**
  (`pi-bolt-linux-x64-jit.tar.gz`, "JIT on") while the default linux-x64
  asset is "JIT off". Startup timing under identical conditions:
  `createAgentSessionRuntime` **473 ms (JIT off) vs 4 ms (JIT on)**.
  Select it with `PI_BOLT_VARIANT=jit ./scripts/fetch-pi-bolt.sh`. Not
  made the default: no measured user-facing difference beyond startup,
  and the stock asset is the upstream-documented default.

## Hardening addendum (2026-12-24): compile-script cache & input guards

A review round on `scripts/compile-pi-bolt.sh` produced four fixes, each with
a mock-curl regression test (`scripts/compile-pi-bolt.test.mjs`, now 23/23):

- **SIGPIPE guard inversion (the sharp one).** The traversal guard was
  `tar -tzf … | grep -q …` under `set -o pipefail`. Real kit listings are
  ~660 KB — past the ~64 KB pipe buffer — so `grep -q` exited at its first
  match, SIGPIPE'd `tar` (rc 141), and `if ! pipeline` read that as CLEAN:
  the guard passed exactly the biggest, offending archives. Now the listing
  is captured once and grepped via here-strings (no writer can be
  SIGPIPE'd), and symlink/hardlink member TYPES are refused too.
- **Cache HITs re-verify before executing.** Publication writes
  `EXTRACTED-SHA256SUMS` (sha of every published kit/runtime file, paths
  relative to the entry); every HIT re-checks it before the compile runs the
  cached bun. Mismatch/missing record ⇒ warn + treat as MISS (re-download);
  the consume gate refuses a checksum-failing entry even when repopulation is
  impossible (offline) — it warns and runs the plain compile. The cache root
  is created mode 700 when the script creates it.
- **`PI_BOLT_VERSION` / `PI_BOLT_KIT_PLATFORM` validation.** Both feed
  release URLs AND cache paths the script `rm -rf`s and `mv`s. Tags must be
  `bolt-v` + `[A-Za-z0-9._+-]+`, platforms `^[a-z0-9_-]+$`; implausible
  shapes (e.g. `x/../evil`) are refused before any network use. Bare values
  normalize a leading `v` (`v1.4.9` ≡ `1.4.9` → `bolt-v1.4.9`), which
  previously produced `bolt-vv1.4.9` — a URL that can never exist.
- **Apostrophe-safe `node -p`.** `PKGS` was read with the repo path
  interpolated into single-quoted JS: a repo under `/home/jo/O'Brien/dev`
  made `node -p` syntax-error and the package-extension farm silently
  shipped without the npm extensions (worse: the interpolation point was JS
  injection surface). The path now passes via `REPO_PATH` env.

## Known gaps / limitations (why this is experimental)

1. **Without Node's `--import` preload, little-coder's tracked-children
   registry is empty** — so `/subprocesses` list/stop and `/memory`'s
   live-children listing go blind to bash-tool children under bolt. The Node
   launcher preloads `.pi/extensions/_shared/subprocess-preload.mjs`, which
   monkey-patches `childProcess.spawn` to register every child in the shared
   tracked-children registry; the native binary **cannot be Node-preloaded**,
   so under bolt nothing gets registered and the two consumers above see an
   empty registry.
   - What is _likely_ not lost: the 30-min stuck-tool kill. The
     `tool-timeout` extension arms a wall-clock timer and calls
     `ctx.abort()`; the stuck-process kill itself comes from pi's BUILT-IN
     bash tool (`killProcessTree` registered on the abort event) — code
     bundled INSIDE the bolt binary — so the kill most likely still works
     under bolt. Runtime-verified in a separate session: the abort→kill
     path was exercised under bolt and the stuck command was killed at the
     tool timeout.
   - _Mitigation idea:_ until the registry is restored, treat `/subprocesses`
     and `/memory`'s live-children listing as unreliable under bolt; a
     bolt-side re-implementation of child tracking would need pi's process
     API to expose a registration hook.

2. **No V8 heap cap.** `--max-old-space-size` / `LITTLE_CODER_MAX_OLD_SPACE_MB`
   is a Node/V8 knob and does not apply to the native binary. little-coder's
   per-process heap budgeting (`docs/architecture.md` "Memory & concurrency")
   is not reproduced here. (Bolt's claimed lower baseline memory partially
   offsets this, but the explicit cap is gone.)

3. **Different pi version.** little-coder pins
   `@earendil-works/pi-coding-agent@^0.85.1`; the bolt-v1.4.1 build this
   branch was first verified against was built on pi v1.9.0, and the current
   latest, bolt-v1.4.9, bundles Pi 1.10.0. So bolt runs a _newer_ pi than the
   Node build. Extensions loaded fine at boot, but runtime behavior (model
   routing, session handling, RPC) can differ between pi 0.85.x and 1.x and is
   not fully validated here.

4. **Model/auth (now verified).** The original verification runs used
   `--print` with no provider auth (fails/returns at the model step after
   extensions load), proving only the _extension-load_ path. A full
   interactive session with a live provider has since been run under bolt
   in a separate session, closing this gap.

5. **Update checking covers little-coder, not the Pi-Bolt binary.** Both
   launchers now run the same cache-only little-coder update phase, including
   the TTY install prompt and `--no-update-check` handling. The launcher does
   not check for a newer Pi-Bolt release; release fetch/compile policy remains
   in the fetch and compile scripts. The pi upstream version/changelog
   behavior remains runtime-specific (gap 3).

6. **Agent directories are shared by default.** Both Node and Bolt use
   `~/.pi/agent`, matching regular Pi behavior. An explicit
   `PI_CODING_AGENT_DIR` is honored by both launchers; use different explicit
   paths when isolation between the runtimes is required.

7. **Version-stamp semantics are bolt-specific (manifest-first, probe-only-when-needed,
   never `0.0.0`).** The stamp value comes from the `pi-bolt.txt` manifest
   NEXT TO the `pi` binary FIRST (format: `Pi-Bolt X (Pi Y), <plat>, JIT
on/off, built <date>`; the binary path is realpath-resolved so a
   PATH-symlinked install finds the manifest in its build dir). The
   `--version` probe — which spawns the full ~250 MB native binary — runs
   ONLY when a stamp write would need a value (settings lack `quietStartup`
   or a usable `lastChangelogVersion`) AND the manifest is absent or
   unparseable. The binary prints `0.0.0` as its version whenever its own
   directory lacks the sibling `package.json` (the file it reads the
   version from at runtime); that placeholder value is NEVER stamped
   (neither from the probe nor from a manifest) — stamping it would poison
   `lastChangelogVersion` and make pi's "What's New" render every launch.
   On a bare-binary first launch where the stamped version already exists
   in `settings.json`, the stamp stays (e.g. `0.85.1` from the Node build),
   so "What's New" re-renders on every bolt launch when runtimes share a
   directory. Bolt's dedicated default agent directory (gap 6) sidesteps this;
   an explicitly shared `PI_CODING_AGENT_DIR` can still flap the stamp.

8. **`LITTLE_CODER_MAX_OLD_SPACE_MB` is deliberately not exported.** The Node
   launcher exports the resolved heap cap into its child env; the bolt
   launcher does not — the bolt tree has no V8 to apply a cap to (see gap 2).
   This is the one env-shape difference vs the Node build.

9. **Fetch-script platform support is POSIX-only.**
   `scripts/fetch-pi-bolt.sh` covers Linux (x64 + arm64) and macOS
   (Apple-silicon arm64 only; stock macOS has no `sha256sum`, so the script
   falls back to `shasum`). Windows users should use the official installer
   (install.ps1 from the release page) and point `LITTLE_CODER_BOLT_BINARY`
   at the result (honored only with `LITTLE_CODER_DEV=1` — the knob is
   dev-gated).

## Recommendation

The bolt runtime remains **unsupported for production** until gaps 1–3 are
closed. Default state separation and shared little-coder update checking remove
the launch-order/settings and update-notice divergences, but they do not make
the native runtime equivalent to Node:

- Keep `bin/little-coder.mjs` as the default for interactive and automated
  use. It retains tracked children, the explicit heap cap, and the bundled pi
  version/update behavior.
- Bolt is an opt-in experimental path for startup-latency evaluation. Its
  `/subprocesses` and `/memory` live-child views are unreliable, its native
  process has no V8 heap cap, and its pi version can differ from Node's.
  Use the dedicated default state directory or an explicitly isolated
  `PI_CODING_AGENT_DIR`; do not share one directory between runtimes unless
  that sharing is intentional.

De-risking steps (all completed in a separate verification session):

1. ~~Full interactive session with a live provider under bolt~~ — done
   (gap 4).
2. ~~Subagent dispatch end-to-end under bolt~~ — done (the "Subagents" item
   in Verified is now observation, not expectation).
3. ~~Runtime-verify the abort→kill path under bolt~~ — done: a hung bash
   command dies at the 30-min tool timeout (gap 1).
4. ~~Fetch script + launcher on macOS (darwin-arm64)~~ — done.
