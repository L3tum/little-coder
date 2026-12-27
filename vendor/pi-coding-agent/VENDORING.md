# Vendored: @earendil-works/pi-coding-agent runtime chunk

`vendor/pi-coding-agent/` is the authoritative, reviewable copy of the Pi
runtime chunk that little-coder extends. It replaces the former series of
20 exact-text `oldText` patches against the version-hashed minified bundle.
The other third-party postinstall patches remain in
`scripts/patch-node-modules.mjs`.

## Provenance

| | |
|---|---|
| upstream | `@earendil-works/pi-coding-agent` |
| version vendored | **0.85.1** |
| npm tarball sha256 | `1f498729649bdce647d1160993b4d92bf3c614cc819213bee2f91dd34f2a7af4` |
| upstream chunk | `dist/bundle/chunks/chunk-JVUZSMYM.js` |
| pristine chunk sha256 | `3d8b2dec97ff9fe4cabef1c69899b00cb8257c625fb0f66c52f4d9914a6b4232` |
| patched minified chunk sha256 | `e777e572049ba770e7c14107c09121e4e92ab2ba7ed1eb61d6cf894bf589abc2` |
| previous formatted vendored chunk sha256 | `5372be6dafc8a613d7f5a8c258ceccefb00cad1c6145664bb3fceb81395e5bc8` |
| vendored formatted chunk sha256 | `1ab012e4ece8274d1811df4f7b80da05ed47f79a42f9a0d4a0734b1b49677a0e` |
| license | MIT |

The pristine chunk came from the npm registry tarball for 0.85.1. The 20
local edits were applied to that pristine file, then the result was formatted
with Prettier so the behavioral changes are ordinary reviewable source rather
than changes to an opaque minified blob. `UPSTREAM-SHA256SUMS` records the
pristine upstream hash; it does not describe the locally edited working copy.

## How postinstall uses it

`syncPiBundleChunk` in `scripts/patch-node-modules.mjs` resolves the runtime
chunk through the same stable AgentSession anchor used by the old patcher and
copies this vendored file over `node_modules/@earendil-works/pi-coding-agent/
dist/bundle/chunks/chunk-JVUZSMYM.js`. The copy is idempotent: an already
vendored chunk is left untouched.

The installed chunk must have the vendored filename and must be the known
pristine upstream chunk, the known previously patched minified chunk, or the
previous formatted vendored chunk. The last case lets postinstall advance an
existing formatted installation to this M1 edit without overwriting an
unrecognized local edit. If pi is not installed, postinstall skips the optional
vendor synchronization as before. If pi is installed but the chunk is absent,
the filename changes, or its contents are unknown, postinstall fails loudly and
reports that the vendored chunk must be updated; it never silently re-targets
an old chunk to a new pi layout.

## Local edits baked into the chunk

The former 20 patches are now source edits in this file. Search for
`little-coder:` to review them. They implement:

- pending preflight prompt state, visible steering, and cancellation through
  `AgentSession`, the extension context, and the TUI;
- cancellation of a pending prompt on escape, extension abort, session abort,
  and disposal;
- pending-prompt working-indicator and editor restoration behavior; and
- session-store payload pruning before compaction, including tool-result child
  message payloads while retaining safe result metadata and custom-message
  extension details, plus rehydration for branches and the no-minimum-size
  compaction path.

These edits are intentionally kept here, not duplicated as active exact-text
patches in the postinstall script.

## Updating to a new upstream version

1. Fetch the new `@earendil-works/pi-coding-agent` tarball and identify the
   runtime chunk containing AgentSession and InteractiveMode.
2. Replace the vendored chunk with that chunk's formatted source, re-apply the
   local edits above, and update the filename if the hash in the filename
   changed. Do not silently copy an old chunk into a new pi layout.
3. Update `UPSTREAM-SHA256SUMS`, the provenance hashes in this file, and the
   known upstream/legacy hashes in `scripts/patch-node-modules.mjs`.
4. Run `node scripts/patch-node-modules.mjs`, the patch-node-modules tests,
   and the pi runtime/concurrency checks. A filename or content mismatch is a
   required review gate, not something to ignore.
