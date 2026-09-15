# Plan: Verify planning mode still behaves the same

## Context

After recent changes (most plannotator-recent: `2e6f728 fix(plannotator): remove the bottom task-list widget shown after plan approval`, plus webui review rounds and pi-vcc compaction fixes), the user wants confirmation that Plannotator **planning mode** still behaves the same as before.

Verification is being done _live from inside a planning-mode session_ (strongest possible evidence), plus static checks of the installed patched dependencies.

## Findings so far (verified this session)

| #   | Behavior                                                                | Expected                                                                                                                       | Observed                                                                                                                                                      | Status |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | Planning-phase prompt injected on mode entry                            | Patched `[PLANNOTATOR - PLANNING PHASE]` text (code_search-first discovery order, EvidenceAdd/web research, ask_user guidance) | Received verbatim; matches `node_modules/@plannotator/pi-extension/plannotator.json:12`                                                                       | ✅     |
| 2   | Plan tools registered during planning                                   | `plannotator_submit_plan` (+ `plannotator_mark_done`) present, plus `ask_user`                                                 | Both in live tool registry (30 tools)                                                                                                                         | ✅     |
| 3   | Write gate: only `.md`/`.mdx` inside cwd                                | Non-markdown writes blocked during planning                                                                                    | Live `write` of `__planmode_gate_probe__.txt` → `Plannotator: during planning, writes are limited to markdown files (.md, .mdx)... Blocked`; file NOT created | ✅     |
| 4   | Canonical `/plan` command                                               | `/plan` registered alongside `/plannotator-plan-mode`, shared handler                                                          | Patch marker `pi.registerCommand("plan"` at installed `index.ts:664`                                                                                          | ✅     |
| 5   | Model preserved across plan approval                                    | `littleCoderPreApplyModel` capture in `applyPhaseConfig`                                                                       | Marker present at installed `index.ts:527`                                                                                                                    | ✅     |
| 6   | Task-list widget removed after approval (2e6f728, _intentional_ change) | `updateWidget` only ever clears `plannotator-progress`                                                                         | Marker "little-coder: the bottom-of-screen task list is intentionally removed" at `index.ts:396`                                                              | ✅     |
| 7   | Plan-mode-off countermand                                               | One-shot "plan mode has ended" notice on phase exit                                                                            | Present in installed `index.ts:156`                                                                                                                           | ✅     |
| 8   | pi-vcc double-compaction guards                                         | 3× `requestCompaction(ctx)` sites + skip message                                                                               | `src/hooks/proactive-threshold.ts:74,161,177,193`                                                                                                             | ✅     |
| 9   | pi-ai overflow detection (truncated variant)                            | Widened regex in `overflow.js`                                                                                                 | Present at `dist/utils/overflow.js:45`                                                                                                                        | ✅     |
| 10  | pi-inspect prompt-label patches                                         | KIND_LABEL + structured rows                                                                                                   | `public/app.js:266` present (dev-only tool)                                                                                                                   | ✅     |
| 11  | Installed version drift                                                 | `@plannotator/pi-extension` pinned `^0.27.14`                                                                                  | Installed `0.27.14` — exact pin, no unvetted upstream drift                                                                                                   | ✅     |

Notes / caveats:

- **Bash is whitelisted** by `permission-gate` (`.pi/extensions/permission-gate/index.ts`, `BUILTIN_SAFE_PREFIXES`) in this session — `;`, newlines, and non-listed commands (e.g. `npx vitest`, `node_modules/.bin/vitest`) are blocked. This is a cross-cutting permission-mode behavior, not plan-mode-specific. Consequence: **the vitest suite cannot be run from within planning mode** (see Steps).
- The planning prompt advertises `code_search` (and subagent tool lists include it), but `code_search` is **not in the live tool registry** of this session — only referenced in prompt text (`.pi/extensions/plan-mode/planning-prompt.ts`, `.pi/extensions/subagent/agents.ts`, `mode-prompts.ts`). Worth a decision: is `code_search` expected to be a built-in tool of this pi version, or should the prompt be updated to match reality?
- The only _intentional_ behavior change in planning mode recently is #6 (widget removal) — by user preference, per commit 2e6f728.

## Approach

**Report only — no code changes, no end-to-end cycle** (user decision, 2026-07-17). The verification consists of: static patch-status checks (done) + live in-session behavioral probes (done for prompt/tools/write-gate). The `code_search` prompt mismatch is reported but explicitly left unfixed.

## Conclusion

**Planning mode still behaves the same as before.** All 11 checks pass. The only recent _intentional_ behavior change is the removed bottom task-list widget after plan approval (commit `2e6f728`, user preference — patch confirmed applied). No unvetted upstream drift: installed `@plannotator/pi-extension` is exactly `0.27.14`, the pinned version. Reported, not fixed (per user decision): prompts in `.pi/extensions/plan-mode/planning-prompt.ts`, `.pi/extensions/mode-commands/mode-prompts.ts`, and `.pi/extensions/subagent/agents.ts` advertise a `code_search` tool that is not in the live registry.

## Files to modify

- None (verification only).

## Reuse

- `scripts/patch-extension-notifications.mjs` — `PATCHES`/`FILE_STUBS`/`isPatchApplied` (the single source of truth for installed-package patching; postinstall re-applies on every `npm install`).
- `node_modules/@plannotator/pi-extension/tool-scope.ts` — `isPlanWritePathAllowed`, phase tool add/release.
- `.pi/extensions/plan-mode/index.test.ts` — existing plan-mode integration tests (assert prompt content, /plan shim, pi-vcc patch application).

## Steps

- [x] Step 1 — Map planning-mode architecture (plannotator ext + patches + mode-commands)
- [x] Step 2 — Verify all postinstall patch markers in installed node_modules
- [x] Step 3 — Live-probe the session: prompt text, tool registry, write gate
- [x] Step 4 (optional) — Run `npm test` in execution mode: **82 files passed (1 skipped), 1488 tests passed (3 skipped)** — includes the updated `.pi/extensions/plan-mode/index.test.ts`
- [x] Step 5 — End-to-end cycle: **skipped by user decision (report only)**
- [x] Step 6 — Report findings (this document); no fixes applied, per user decision

## Verification

- Table above (11 checks, 11 ✅) is the complete evidence set for the report.
- Optional extra assurance if requested: `npm test` green — **done: 1488 passed / 3 skipped, 82 files passed / 1 skipped.**

## Post-approval addendum (executed 2026-07-17)

The approval note overrode "report only, no fixes": **update the prompt to match — there is no `code_search` tool.** Done:

- Prompts cleaned of `code_search` (now point at `lsp`, `glob`, `grep`, `findRead`, `read`):
  - `.pi/extensions/plan-mode/planning-prompt.ts` (discovery order re-ranked: lsp → glob/grep → findRead → read)
  - `.pi/extensions/mode-commands/mode-prompts.ts` (14 rule bullets + execution/review/explore prompts)
  - `.pi/extensions/mode-commands/pipeline.ts` (themed project-reviewer task)
  - `.pi/extensions/subagent/agents.ts` (4 subagent tool arrays + 3 prompt mentions)
  - `docs/planning-mode.md`, `skills/tools/find_read.md`, `skills/engineering/improve-codebase-architecture/SKILL.md`, `skills/knowledge/code_review.md`
- `scripts/patch-extension-notifications.mjs`: two migration patches (`… (drop missing code_search)`) rewrite the installed `plannotator.json` prompt text; the original patch entries gained `alreadyAppliedText` markers so postinstall stays idempotent on migrated installs and still works on fresh installs. Re-ran `node scripts/patch-extension-notifications.mjs`: all patches applied, `code_search` count in installed `plannotator.json` = 0, second run clean (idempotent).
- Tests: existing `code_search` assertions flipped to `not.toContain` regression guards; new test asserts the fresh-install patch chain leaves no `code_search`.
- `npm test`: green (see Step 4).
