import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { lstatSync } from "node:fs";
import { unlink } from "node:fs/promises";
import {
  normalizeDeletePath,
  normalizeWritePath,
} from "../_shared/normalize-write-path.ts";
import { getToolPath } from "../_shared/get-tool-path.ts";
import { harnessIntervention } from "../_shared/intervention.ts";

// Session-scoped `delete`: the agent can create files with `write` but has
// no first-class, session-aware way to clean them up — today that means raw
// `rm` shell commands, which sit outside the session-scoped tool safety
// model. The `delete` tool restricts itself to files written earlier in the
// same session with `write`:
//
//   TRACK — a `tool_result` handler: when toolName === "write"
//           (case-insensitive) and isError === false, add the written
//           file's canonical path to the current session's set.
//   SERVE — `delete`'s execute() deletes only files in the current
//           session's set; anything else is refused with the contract
//           restated to the model.
//
// Why `tool_result`, not `tool_call`: `tool_call` fires pre-execution.
// A blocked call (any `tool_call` gate) returns an immediate result and
// never emits a `tool_result` extension event (agent-loop's "immediate"
// path skips afterToolCall); an execution failure (the built-in write
// throws) DOES emit a `tool_result` with isError: true. Both non-success
// paths therefore fail closed — only successfully executed writes are
// ever tracked. `tool_result` also carries the executed input, so
// write-guard's in-place `/foo.md` → `<cwd>/foo.md` rewrite (same object
// flows through beforeToolCall → execution → afterToolCall) is already
// reflected in the tracked path.
//
// Canonical keys use the shared delete-target resolver: existing parent
// directories are resolved in kernel order (including symlink/..) while the
// final component is preserved for unlink. Thus an alias and its real parent
// produce one key, and unlink removes the same directory entry that was
// tracked. Ambiguous missing/.. and dangling-parent paths are refused rather
// than being lexically collapsed.
//
// Gate parity with write:
//   - permission-gate.getExternalWorkspaceAccess has a `delete` case
//     mirroring `write`, so external paths honor the workspace policy;
//   - the security extension's protected-path check covers `delete`
//     alongside `write`/`edit` — .env/keys/.git stay un-removable.
//
// Session identity follows the checkpoint extension: the session file's
// basename, "default" when there is no session file. session_start pins
// the current session with a FRESH EMPTY set for all five reasons
// (startup/reload/new/resume/fork) — a resumed session deliberately
// starts with nothing deletable (fail-closed; re-writing the file in
// the live session re-arms it). JSONL backfill is a documented
// follow-up, not v1. session_shutdown drops the shutting-down
// session's entry (pi emits on the OUTGOING runner, so the handler's
// ctx is still the shutting-down session's).
//
// Plan-mode treatment of delete (now gated, not gapped): plannotator's
// planning phase restricts write/edit to markdown files inside cwd, and
// the plan-delete-guard extension gives delete the SAME treatment — it
// queries plannotator's phase via the official side-effect-free
// `plan-mode` status request and blocks anything but markdown files inside
// cwd while the phase is planning (exactly the files a planning agent can
// have created itself; fail-open when plannotator is absent). The legacy
// prompt-only plan mode gates nothing machine-side — for delete as for
// write/edit. Protected paths remain hard-blocked by the security gate in
// every mode.
//
// Residual TOCTOU window (documented, accepted): tracking is by canonical
// PATH STRING, not inode. Symlink swaps are safe (rm unlinks the link, not
// the target) and directory swaps hit EISDIR, but a file removed and
// recreated out-of-band as a NEW regular file at the same path passes the
// checks and is deleted. Hardening (record mtime/inode at track time,
// re-check before rm) would falsely refuse files that were EDITED after
// the write (edit changes mtime and often the inode), so the narrow window
// stays open in v1.
//
// Loop-invariant pinning: "blocked writes never track" rests on pi's agent
// loop (the immediate-result path skips afterToolCall, so a gate-blocked
// call emits no tool_result event; a failed execution emits isError: true).
// The unit suite pins the extension's side structurally (delete's tool_call
// preflight never tracks writes) and behaviorally (isError and blocked-result
// shapes are untracked); the full-stack pin is a tracked E2E —
// plans/session-delete-blocked-write-e2e.md.

/** sessionKey -> canonical paths written successfully in that session.
 *  Deliberately UNBOUNDED (plain Map — no checkpoint-style eviction):
 *  the sets hold path strings (trivial memory), and a cap would silently
 *  evict old writes, making them undeletable despite having been written
 *  this session. Entries are dropped on session_shutdown. */
const trackedWrites = new Map<string, Set<string>>();

/** Session identity (checkpoint convention): the session file's basename,
 *  "default" when the session has no file (in-memory session, or a ctx
 *  that carries no session manager). */
function sessionKey(
  ctx:
    | {
        sessionManager?: { getSessionFile?: () => string | undefined };
      }
    | undefined,
): string {
  const file = ctx?.sessionManager?.getSessionFile?.();
  return (
    (typeof file === "string" && file ? file.split("/").pop() : undefined) ??
    "default"
  );
}

/** Canonical matching key for the exact directory entry unlink will remove.
 *  Tracking and deletion both run through this, so `foo.md`, `./foo.md`,
 *  `/foo.md`, and symlinked-parent aliases key identically for a given cwd. */
export function canonicalPath(
  inputPath: string,
  cwd: string = process.cwd(),
): string {
  return normalizeDeletePath(inputPath, cwd).path;
}

/** Test hook (checkpoint's `__checkpointTest` shape): reset the tracked
 *  map and expose it (plus the pure helpers) for assertions. */
export const __sessionDeleteTest = {
  resetTracked: (): void => {
    trackedWrites.clear();
  },
  trackedWrites,
  canonicalPath,
  sessionKey,
};

/** One refusal result, restating the contract so the model stops retrying.
 *  `targetExists` picks the actionable branch: an EXISTING file cannot be
 *  re-created with write (write-guard blocks writes to existing files), so
 *  the only removal path for it is an approved shell command; a MISSING
 *  file just needs the "not written here" explanation. */
function refusal(
  target: string,
  targetExists: boolean,
): {
  content: { type: "text"; text: string }[];
  details: Record<string, never>;
  isError: boolean;
} {
  const branch = targetExists
    ? `It exists, but is outside delete's contract — edit modifies existing files; use an approved shell command to remove it. `
    : `It does not exist (already removed, or never written in this session). `;
  return {
    content: [
      {
        type: "text",
        text:
          `Delete refused — ${target} was not written in the current session with the write tool.\n` +
          `\n` +
          `Only files created by a successful write in this session can be deleted. ${branch}` +
          `Do NOT retry delete on this path.`,
      },
    ],
    details: {},
    isError: true,
  };
}

type DeleteInterventionContext = Parameters<typeof harnessIntervention>[0];

/** Refuse an unresolved delete without exposing the normalizer's internal
 *  error to the model. Use the raw spelling for the refusal only; never fall
 *  back to a lexical target that could name a different tracked file. */
function unresolvedDeleteRefusal(
  rawPath: string,
  ctx: DeleteInterventionContext,
  error: unknown,
): ReturnType<typeof refusal> {
  harnessIntervention(
    ctx,
    `delete refused for ${rawPath} — path could not be resolved unambiguously: ${(error as Error).message}`,
  );
  return refusal(rawPath, false);
}

export default function (pi: ExtensionAPI) {
  // ── Track: a successful write in this session becomes deletable ─────────
  pi.on("tool_result", (event, ctx) => {
    if (String(event.toolName ?? "").toLowerCase() !== "write") return;
    if (event.isError) return;
    const input: Record<string, unknown> =
      event.input && typeof event.input === "object"
        ? (event.input as Record<string, unknown>)
        : {};
    // Same `path`/`file_path` dual-key convention as the gate sites
    // (shared helper — see _shared/get-tool-path.ts).
    const rawPath = getToolPath(input);
    if (!rawPath) return;
    const key = sessionKey(ctx);
    let target: string;
    try {
      target = canonicalPath(rawPath, ctx.cwd);
    } catch {
      // A successful write with an unresolved/ambiguous alias is not
      // deletable. Never fall back to a lexical key that could name another
      // file when the delete call is made.
      return;
    }
    let set = trackedWrites.get(key);
    if (!set) {
      set = new Set();
      trackedWrites.set(key, set);
    }
    set.add(target);
  });

  // ── Session lifecycle ───────────────────────────────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    // All five reasons (startup/reload/new/resume/fork) pin the current
    // session with a fresh/empty set — no per-reason branching. A resume
    // or reload starts with nothing deletable (fail-closed; the write
    // must happen in the live session).
    trackedWrites.set(sessionKey(ctx), new Set());
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // The ctx is the shutting-down session's (pi emits on the outgoing
    // runner before swapping), so its key is exactly the entry to drop.
    trackedWrites.delete(sessionKey(ctx));
  });

  // ── Preflight: keep canonicalization failures behind delete's contract ──
  // permission-gate normalizes write/delete paths in tool_call, before this
  // tool's execute() runs. Refuse unresolved paths here as well so that
  // normalizer error cannot leak as the tool result. Tracking remains
  // tool_result-only; this handler never arms a write.
  pi.on("tool_call", (event, ctx) => {
    if (String(event.toolName ?? "").toLowerCase() !== "delete") return;
    const input: Record<string, unknown> =
      event.input && typeof event.input === "object"
        ? (event.input as Record<string, unknown>)
        : {};
    const rawPath = getToolPath(input);
    if (!rawPath) return;
    try {
      // Mirror permission-gate's write/delete normalization, then preflight
      // the delete resolver itself. Either failure is a contract refusal.
      normalizeWritePath(rawPath, ctx.cwd);
      canonicalPath(rawPath, ctx.cwd);
    } catch (error) {
      const result = unresolvedDeleteRefusal(rawPath, ctx, error);
      return { block: true as const, reason: result.content[0].text };
    }
  });

  // ── Serve: the delete tool ──────────────────────────────────────────────
  pi.registerTool({
    name: "delete",
    label: "Delete",
    description:
      "Delete a file. Only files written in the current session with the write tool can be deleted — deleting any other file is refused. Use it for scratch/temp files you created this session.",
    promptSnippet:
      "delete(path): delete a file this session's write created — nothing else is deletable.",
    promptGuidelines: [
      "delete only removes files that write created in the current session — any other target is refused. Use it to clean up scratch/temp files you created this session; use edit to modify existing files and an approved shell command for directories or bulk cleanup.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "Path of the file to delete" }),
    }),
    // Small models send file_path where the schema says path — alias it
    // before validation (findRead's prepareArguments precedent; the
    // tracker mirrors the same dual-key read).
    prepareArguments(args: unknown): { path: string } {
      const input =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      const path =
        typeof input.path === "string"
          ? input.path
          : typeof input.file_path === "string"
            ? input.file_path
            : "";
      return { path };
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawPath = typeof params.path === "string" ? params.path : undefined;
      if (!rawPath) {
        return {
          content: [
            { type: "text" as const, text: "Error: delete requires a path." },
          ],
          details: {},
          isError: true,
        };
      }
      let target: string;
      try {
        target = canonicalPath(rawPath, ctx.cwd);
      } catch (error) {
        return unresolvedDeleteRefusal(rawPath, ctx, error);
      }
      const set = trackedWrites.get(sessionKey(ctx));
      if (!set || !set.has(target)) {
        harnessIntervention(
          ctx,
          `delete refused for ${target} — only files written in this session with write can be deleted.`,
        );
        let targetExists = false;
        try {
          lstatSync(target);
          targetExists = true;
        } catch {
          // A dangling final symlink still exists as a directory entry;
          // lstat distinguishes it from an already-removed target.
        }
        return refusal(target, targetExists);
      }
      try {
        // `unlink`, not `fs.rm`: rm (internal rimraf) treats a
        // concurrently-removed file as success ("The file is already
        // gone"), so a parallel duplicate delete would report BOTH
        // results as "Successfully deleted". `unlink` surfaces the
        // loser's ENOENT, which we classify truthfully as "Already
        // deleted" (see the parallel-duplicate test). Everything else
        // is equivalent here: both remove exactly one path, both fail
        // EISDIR on directories, and both remove the link itself for
        // symlinks.
        await unlink(target);
      } catch (e) {
        // Error classification: the file may have moved on since the write
        // (TOCTOU). Surface a clean classified result, never a crash.
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          // Removed out-of-band after the write: the desired end state
          // (gone) already holds. Drop the stale entry and classify.
          set.delete(target);
          return {
            content: [
              {
                type: "text" as const,
                text: `Already deleted: ${target} no longer exists (it was removed out-of-band).`,
              },
            ],
            details: {},
            isError: true,
          };
        }
        if (code === "EISDIR") {
          return {
            content: [
              {
                type: "text" as const,
                text: `Delete refused — ${target} is a directory; delete only removes single files.`,
              },
            ],
            details: {},
            isError: true,
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `Delete failed for ${target}: ${(e as Error).message}`,
            },
          ],
          details: {},
          isError: true,
        };
      }
      set.delete(target);
      return {
        content: [
          { type: "text" as const, text: `Successfully deleted ${target}` },
        ],
        details: {},
      };
    },
  });
}
