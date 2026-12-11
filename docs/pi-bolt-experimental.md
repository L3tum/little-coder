# Experimental: running little-coder on Pi-Bolt (native runtime)

> **Status: EXPERIMENTAL.** This branch is a proof-of-concept for running
> little-coder's agent stack on [Pi-Bolt](https://github.com/opensec-git/Pi-Bolt)
> — Pi compiled ahead-of-time to a single native executable — instead of the
> bundled Node + `@earendil-works/pi-coding-agent` JS runtime. Do **not** merge
> to `main` without resolving the open gaps below.

## Why this exists

little-coder's current runtime is Node + the pi coding-agent npm package,
launched by `bin/little-coder.mjs`:

```
node --max-old-space-size=N --import <preload> <piEntry> <piArgs>
```

Pi-Bolt ("Pi, compiled ahead of time to one native executable") claims
~10× faster startup, ~7× less CPU and ~4.5× less memory than Pi on Node, with
**no Node.js required**. This branch evaluates whether little-coder's extension
stack runs under it.

## What changed on this branch

| File | What |
|------|------|
| `bin/little-coder-bolt.mjs` | New launcher that spawns the **native** Pi-Bolt binary instead of `node <piEntry>`. Replicates the Node launcher's AGENTS.md base prompt, cwd AGENTS.md append, full extension set, `quietStartup`/`lastChangelogVersion` settings stamps, and signal forwarding — so the only variable vs the Node build is the runtime. |
| `scripts/fetch-pi-bolt.sh` | Downloads + SHA-256-verifies the Pi-Bolt release binary into `./pi-bolt-runtime/pi`. Manual/vendor step only; not part of the normal install. |
| `docs/pi-bolt-experimental.md` | This document. |

The Node build is **untouched** — `bin/little-coder.mjs` and the whole
extension set still work exactly as before. This branch only *adds* an
alternative runtime path.

## How to try it

```bash
# 1. Get the Pi-Bolt binary (downloads into pi-bolt-runtime/, verified):
./scripts/fetch-pi-bolt.sh
#    … or point at an existing binary:
#    export LITTLE_CODER_BOLT_BINARY=/path/to/pi

# 2. Launch little-coder under bolt:
node bin/little-coder-bolt.mjs            # interactive
node bin/little-coder-bolt.mjs --print "hi"   # non-interactive smoke test
```

The launcher finds the binary in this order:
`$LITTLE_CODER_BOLT_BINARY` → `<pkgRoot>/pi-bolt-runtime/pi` → `~/.pi-bolt/pi`
→ `pi-bolt` on PATH.

## Verified (on this branch, linux-x64, Pi-Bolt 1.4.1 / pi 1.9.0)

- **Full extension stack loads.** The bolt binary was launched with little-coder's
  entire generated extension set (52 `--extension` flags ≈ 110 args) plus the
  `AGENTS.md` base system prompt. Result: clean boot, no load errors, and a
  little-coder extension registering keybindings on init
  (`[powerline-footer] Shortcut conflict …`) — proof the extensions executed.
- **Startup.** Cold `--print` run with the full extension set: **~0.36 s**
  wall clock on this host, vs a several-second Node launch (Node must start a
  V8 isolate + import the pi bundle + eval every extension). This is the
  "10× faster start" claim, realized on little-coder's own config.
- **Flags.** Bolt's CLI exposes every flag the Node launcher uses:
  `--system-prompt`, `--append-system-prompt`, `--extension`,
  `--no-context-files`, `--no-extensions`, `--print`, `--model`.
- **Subagents.** The subagent runner (`resolvePiSpawn()`) already handles a
  non-Node `process.execPath`: under bolt it spawns `<boltBinary> <piArgs>`
  with no prefix and correctly *skips* the Node-only heap cap. So subagents
  are expected to work without modification (not exercised end-to-end here —
  needs a model call).

## Known gaps / limitations (why this is experimental)

1. **`tool-timeout` enforcement is DISABLED.** little-coder preloads
   `.pi/extensions/_shared/subprocess-preload.mjs` via Node's `--import`, which
   monkey-patches `childProcess.spawn` to register every child in a
   tracked-children registry. The `tool-timeout` extension reads that registry
   to kill a tool call that runs past ~30 min. The native binary **cannot be
   Node-preloaded**, so no children get registered and `tool-timeout` has
   nothing to act on. The extension still loads (and its *semantic-completion*
   timer still fires), but the **stuck-process kill is lost**.
   - *Mitigation idea:* bolt's own tool-timeout semantics may cover part of
     this; or a bolt-side extension could re-implement child tracking via pi's
     process API if one is exposed.

2. **No V8 heap cap.** `--max-old-space-size` / `LITTLE_CODER_MAX_OLD_SPACE_MB`
   is a Node/V8 knob and does not apply to the native binary. little-coder's
   per-process heap budgeting (`docs/architecture.md` "Memory & concurrency")
   is not reproduced here. (Bolt's claimed lower baseline memory partially
   offsets this, but the explicit cap is gone.)

3. **Different pi version.** little-coder pins
   `@earendil-works/pi-coding-agent@^0.85.1`; **Pi-Bolt is built on pi v1.9.0**.
   So bolt runs a *newer* pi than the Node build. Extensions loaded fine at
   boot, but runtime behavior (model routing, session handling, RPC) can differ
   between pi 0.85.x and 1.9.0 and is not fully validated here.

4. **Model/auth not exercised.** The verification runs used `--print` with no
   provider auth (fails/returns at the model step after extensions load), so
   the *extension-load* path is proven but a full interactive session with a
   live model has not been run on this branch.

## Recommendation

The bolt runtime is a **viable** alternative for little-coder's launch path —
the extension stack loads and starts in well under a second. Before any real
adoption, decide how much you need:

- If you can live without the 30-min stuck-tool kill and the explicit heap cap
  (gap 1 & 2), and are comfortable running pi 1.9.0 instead of 0.85.x (gap 3),
  bolt is a strong candidate, especially where startup latency matters.
- Otherwise, keep the Node build as the default and treat bolt as an opt-in
  (`LITTLE_CODER_RUNTIME=bolt` style toggle) behind those caveats.

Next steps to de-risk:
1. Run a real interactive session with a live provider under bolt (gap 4).
2. Exercise a subagent dispatch end-to-end (gap "subagents").
3. Decide the `tool-timeout` story (gap 1) — accept the gap or port it.
