# Web-UI Fixes: Prefix Dirs, Spawn Diagnostics, Discovery, CCTV Wall, Slash Dropdown

## Context

Five reported problems with the little-coder fleet web-UI (`.pi/extensions/webui/`):

1. `/web-ui-dirs add <path>` should be a prefix — all directories under `<path>` must be selectable/allowed as spawn points.
2. Spawning a session via the Web-UI doesn't work; child exits with exit code 1.
3. Not all active little-coder processes are discovered/attached when the web-UI is launched.
4. The UI should be a CCTV-style monitor: all attached terminals visible at once as small "screens"; clicking one focuses it as an overlay above the rest.
5. The slash-command list fills half the screen; it should be a drop-down.

All findings below were verified live in this session (hermetic owner TUI in a pty + real spawn via `POST /api/ops`, live process/state inspection of the user's machine, and inspection of the bundled pi RPC mode in `node_modules/@earendil-works/pi-coding-agent/dist/bundle/`).

---

## Issue 1 — prefix-matched dirs must be selectable as spawn points

### Root cause (confirmed with the user)

- Server-side prefix matching **already works**: `isAllowedDir` (`_shared/webui-dir-policy.mjs`) does `abs === pre || pre === "/" || abs.startsWith(pre + sep)`. Verified live: spawn into an existing subdir of an allowed dir succeeds.
- **The spawn dialog cannot express it**: `www/index.html` has a `<select id="spawnDir">` populated with the exact allowlist entries plus a free-text `<input id="spawnDirCustom" class="hidden">` — but `openSpawn()` in `www/app.js` re-hides the input and **nothing in the UI ever reveals it**. Users can only pick exact entries → "you cannot select a prefix-matched directory in the webui as a spawn point".
- Secondary gaps:
  - Non-existent target dirs are rejected: `realpathOrNull(expandHome(candidate))` → null for missing paths (verified live: spawn into `/allowed/proj2/new-project` fails).
  - Failure message is garbage: `usageError("dir")` in `server.mjs` renders `` `<dir>` /web-ui-dirs add `<dir>` `` (template only valid for the key `path`).
  - The UI never communicates that subdirs are covered.

### Changes

- `www/index.html` + `www/app.js` + `www/style.css`:
  - Spawn dialog "dir" control: keep the `<select>` of allowlist entries (each labeled `path (and everything under it)`) **and** always show the path text input below it (remove the hidden dance); typing in the input deselects the select and vice versa (the existing `oninput`/`onchange` half-wiring, completed).
  - Fleet banner: render allowed dirs as prefix chips (`dir ↦` — covers everything under it).
- `_shared/webui-dir-policy.mjs` (+ `webui-dir-policy.d.mts` doc): in `isAllowedDir`, when the candidate path does not exist, walk up to the nearest **existing** ancestor and run the prefix check against that (a non-existent candidate equal to the allowed root itself is allowed, since spawn will create it; otherwise the candidate must be strictly inside an allowed dir). Fail-closed behavior otherwise unchanged.
- `webui/rpc-children.ts` `startChild`: after the allow check passes, `mkdir -p` the child cwd (it is inside an allowed dir by construction) so new project folders can be spawned directly; keep a clear error if mkdir fails.
- `webui/server.mjs`: fix `usageError` to emit a proper per-key message (e.g. `dir: a spawn directory under an allowed dir is required (see /web-ui-dirs list)`), keeping the `path` variant for `web-ui-dirs`.

---

## Issue 2 — spawn: make failures diagnosable + fix broken orphan shutdown

### Root cause (user chose "diagnosable + robust")

Full live repro of the spawn flow works (child `ready` in ~2.7 s, alive 30+ s), so the exit-1 is environmental and **currently invisible in the UI**:

- pi RPC mode exits 1 at startup only when (a) an extension fails to load, or (b) no model resolves for the child's cwd/config (verified in `chunks/chunk-JVUZSMYM.js`: `hasRuntimeErrors && process.exit(1)`; `!session.model && process.exit(1)`).
- The child's stderr is only `console.log`'d inside the owner process; the exit code is never stored or surfaced. The UI children table shows only `starting|ready|closing|dead`.
- **Broken orphan shutdown (verified)**: the web-UI child's owner-liveness check (`webui/index.ts` tick, 6×5 s grace) calls `retainedCtx.shutdown()`. In pi RPC mode `ctx.shutdown()` only sets `shutdownRequested`; the process exits only when the _next_ RPC command or `agent_settled` triggers `checkShutdownRequested()` (verified: probe child survived 45+ s after 3 shutdown() calls). An orphaned child therefore either never dies, or dies later with an unrelated code.

### Changes

- `webui/rpc-children.ts`:
  - Keep a rolling **stderr tail** (last ~4 KB) per child and record **exit code + signal** on exit.
  - `listChildren()` entries gain `exitCode?: number | null`, `exited?: boolean`, `stderrTail?: string` (only when non-empty/exit≠0, to keep payloads small).
  - On spawn timeout, include the stderr tail in the thrown error message (sanitized by the existing `sanitizeErrorMessage`).
- `webui/server.mjs`: `children` op passes the new fields through unchanged (it already returns `listChildren()`).
- `webui/index.ts` (webChild branch): after the grace window, the child exits for real — `process.exit(0)` (documented: a web-UI child whose owner is gone is an orphan by definition; this IS the child's own runtime extension). Keep the notify() before exit. Do NOT keep calling `ctx.shutdown()`.
- `www/app.js` + `www/index.html` + `www/style.css`:
  - Children table: show `dead (code N)` and, when `stderrTail` is present, an expandable `<details>` with the tail.
  - Spawn failure toast/error: show the (already sanitized) message incl. stderr tail.

---

## Issue 3 — discovery: register subagents, group them under their parent screen

### Root cause (verified on the live system)

- 6 TUI processes were running; the fleet file had 1 member. TUIs self-register within one 5 s tick once `little_coder.web_ui` is on — so TUI discovery is fine.
- **Subagent processes are hard-excluded**: `webui/index.ts` session_start `if (isSubagent()) return;` and tick `if (ctx.mode !== "tui" && !webChild) return;`. Subagents run in print mode (launcher stdio `["ignore","pipe","pipe"]` when `LITTLE_CODER_SUBAGENT`/`PI_SUBAGENT_DEPTH` is set) and are skipped by both guards, so they never appear and can't be attached.

### Design (per user: subagents are NOT standalone screens — they group under/inside their parent's screen)

- `webui/index.ts`:
  - Remove the session_start subagent exclusion; relax the tick guard to `if (ctx.mode !== "tui" && !webChild && !isSubagent()) return;`.
  - `myMemberFields()`: for subagents add `subagent: true` and `parentPid` — resolved best-effort as the **grandparent pid** (subagent pi runtime → its launcher → the parent pi runtime; read `/proc/<launcherPid>/stat` field 4 on Linux with a graceful fallback; omit when unresolvable → UI degrades to a standalone subagent-badged screen).
  - Owner election stays TUI-only (candidates are `mode === "tui"` — subagent members keep their real mode, e.g. `print`, so no election change needed).
  - Subagents do NOT run the webChild owner-liveness check (they are not web children) and do NOT poll ops (ops poll stays tui/webChild-only).
- `webui/server.mjs` `buildFleetSnapshot`: no structural change needed (members pass through; `subagent`/`parentPid` are plain fields that survive normalization).
- `www/app.js` (wall, see Issue 4): each TUI screen aggregates its subagent members (`parentPid === screen pid`); the screen shows a `⌁N sub` badge; the focused overlay lists subagent sessions under the parent with mini-previews; clicking one opens that subagent's transcript in the same overlay (nested focus, one level). Subagents whose parentPid is unknown render as standalone screens with a `subagent` badge.

---

## Issue 4 — CCTV wall (interaction confirmed with the user)

Every fleet member = a small "screen" on a responsive auto-sized grid, each **live-tailed** (server already supports many concurrent tails: `tail` op + SSE `tail.update` ≤1 Hz per pid, 200-entry history on attach). Click a screen → **full overlay above everything** with complete transcript + composer + controls (reuses the existing detail-pane components: entries, composer, controls, slash palette, extension prompts). **Esc / back button** → wall.

### Changes (client-side, `www/`)

- `index.html`:
  - Replace `#layout` (fleet table + single detail pane) with `#wall` (grid) + `#focusOverlay` (fixed, full-viewport, high z-index) containing the existing detail components.
  - Keep the RPC children table and the New Session button; move them into a compact top bar.
  - Slash palette becomes a drop-down (Issue 5) inside the focused overlay's composer area.
- `app.js`:
  - On `fleet.update`: render one card per member — title (sessionName/cwd basename), badges (owner/running/idle/subagent count), and a **mini transcript** (last ~6 entries from the tail buffer, monospace, small).
  - Auto-`tail` every live member when it appears (and `untail` on reap); per-member client buffer capped at ~200 entries (mini view renders the tail of it).
  - Card click → open focus overlay for that member (history already fetched by `tail`); close on Esc / back.
  - Focused overlay = today's detail-pane logic (send/steer/followUp, abort, compact, model/thinking/tools controls, ext prompts, children sub-list) plus the subagent sub-sessions list (Issue 3).
  - New Session dialog unchanged in behavior (plus Issue 1 dir control).
- `style.css`: grid layout (`repeat(auto-fill, minmax(280px, 1fr))`), card chrome (header + scrolling mini body), overlay styles (fixed inset-0, backdrop, z-index above toasts), focus states.
- No server changes beyond what Issues 1–3 already require.

---

## Issue 5 — slash palette as drop-down

- `www/index.html`: replace the `.slash` chip row with a collapsed control: `Slash ▾` button (in the focused overlay's composer area) → panel with a **search input** (filters by name/description) + grouped list: `control` (drivable, highlighted) vs `terminal` (display-only, dimmed, not clickable).
- `app.js`: open/close on button, close on Esc/outside click; selecting a control command sends it exactly as today (`runOp("send", { pid, text: "/" + name })`); terminal entries show a "use the terminal" hint.
- `style.css`: dropdown panel styles (max-height, scroll); arrow-key + Enter selection included if trivial.

---

## Also fixed (found during investigation)

- `scripts/webui-child-e2e.mjs`: `fileURLToPath` imported from `node:path` (SyntaxError — should be `node:url`); the script currently cannot run at all.
- `CHANGELOG.md`: entry describing the five fixes.

## Files to change

- `.pi/extensions/_shared/webui-dir-policy.mjs` (+ `.d.mts` doc)
- `.pi/extensions/webui/rpc-children.ts`
- `.pi/extensions/webui/server.mjs`
- `.pi/extensions/webui/index.ts`
- `.pi/extensions/webui/www/app.js`, `www/index.html`, `www/style.css`
- `scripts/webui-child-e2e.mjs`
- `CHANGELOG.md`

## Checks

1. `node scripts/webui-child-e2e.mjs` — hermetic spawn→ready→prompt→close E2E (must pass after the import fix; it exercises the real launcher + bundled pi).
2. Live/manual (hermetic pty owner, as done in this session's investigation):
   - Spawn into a **non-existent** subdir of an allowed dir → succeeds, dir auto-created, child ready.
   - Spawn dialog: select entries show "(and everything under it)"; typing a subdir path works.
   - Kill the owner → orphan child exits with code 0 within ~35 s (grace + tick).
   - Children op/UI shows `exitCode` + `stderrTail` after a child dies (verify by closing a child and re-reading `children`, and by a forced disallowed-cwd spawn for the error path).
   - Simulated subagent member (print-mode entry with `subagent`+`parentPid` in the state file) → appears grouped under the parent screen with a badge.
   - Wall: ≥3 members render as live mini-screens; click → overlay; Esc → wall; slash drop-down filters and sends.
3. `npx prettier --check` on all changed files; `node --check` on changed .mjs.

## Risks / follow-ups

- Tail-every-member multiplies SSE frames (members × ≤1 Hz). Bounded and local; if it ever hurts, raise `TAIL_THROTTLE_MS` — acceptable for now.
- Grandparent-pid resolution is Linux/proc-specific; degrades gracefully (standalone subagent badge) elsewhere.
- `process.exit(0)` from the child's webui extension is a deliberate special case for the orphan path only — documented at the call site.
- `mkdir -p` at spawn only ever creates paths already inside an allowlisted dir (allow check runs first) — no new privilege.
- pi RPC `ctx.shutdown()` no-exit behavior is upstream (pi-coding-agent); we stop relying on it in the one place that needed a real exit.
