/**
 * full-transcript: the chat scrollback keeps the WHOLE session branch,
 * not just the current context window.
 *
 * pi renders the transcript from `buildContextEntries()` — on startup,
 * after `/clear`-style rebuilds, and after EVERY compaction, where the
 * handler clears the chat and re-renders only `[summary] + kept entries`.
 * The visible consequence: scrolling up hits a wall at the newest
 * compaction ("older messages aren't loaded, it's just cut off at some
 * point"), even though the entries still exist in the session store and on
 * disk (the append-only session file is never truncated).
 *
 * This extension patches the one rendering choke point
 * (`InteractiveMode.prototype.renderSessionEntries`) so every bulk render
 * walks the FULL session branch instead:
 *   - initial load / resume of a compacted session now shows everything
 *     from the session start (chronologically: old messages, then the
 *     compaction summary, then the kept tail);
 *   - at compaction the pre-compaction history STAYS on screen — the
 *     branch re-render already includes the new compaction entry (and its
 *     cost notice), so the handler's separately-appended duplicate
 *     summary/cost is suppressed for that same render pass;
 *   - every other bulk render (settings-toggle rebuild, session reload) is
 *     the same path: when little-coder's session-store payload pruning has
 *     emptied the pre-compaction payloads in memory, the patch REHYDRATES
 *     the store from disk before the full-branch render (rendering is what
 *     makes the pruned payloads needed again), then immediately re-prunes:
 *     the rendered components own the text, so the store keeps its
 *     lean-memory property.
 *
 * Behavior mirrors exactly what resuming a NEVER-compacted session
 * already does today (there, `buildContextEntries` IS the full branch) —
 * including its startup render cost.
 *
 * Off switch: `little_coder.full_transcript: false` (global, or per-repo in
 * the project's `.pi/settings.json` when trusted) restores stock rendering.
 *
 * Why a prototype patch: the transcript lives entirely inside pi's
 * InteractiveMode (no extension-API reach), the same class instance is
 * reachable through the package root export (`InteractiveMode`), and this
 * is the ONE surface that works in both runtimes little-coder ships:
 * jiti-loaded extensions in node mode and extensions compiled into the
 * Pi-Bolt binary (whose embedded pi cannot be text-patched).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import {
  resolveKey,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";

// ── Pure patch core (exported for tests; no pi imports) ──────────────────

interface BranchEntry {
  id: string;
  type: string;
  firstKeptEntryId?: string;
}

interface SessionStoreLike {
  getBranch?: () => BranchEntry[];
  /** little-coder payload-pruning patch surface (absent on unpatched pi). */
  _lcPruned?: number;
  _lcRehydrate?: () => void;
  _lcPruneBeforeCompaction?: (keepFromId: string) => void;
}

interface InteractiveLike {
  sessionManager?: SessionStoreLike;
}

export interface FullTranscriptPatch {
  /** Render the full branch instead of the passed context-window entries?
   *  Evaluated per bulk render (settings are re-read at session start). */
  enabled: () => boolean;
  /** Identify the compaction-summary message the compaction_end handler
   *  appends after a bulk render (pi uses role "compactionSummary"). */
  isCompactionSummary: (message: unknown) => boolean;
}

/** The newest compaction on the branch, or null. */
export function newestCompaction(branch: BranchEntry[]): BranchEntry | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") return branch[i];
  }
  return null;
}

/**
 * Transform the entries handed to a bulk render. Returns the entries to
 * render plus whether the duplicate-summary guard should be armed (it must
 * cover the compaction_end handler's own summary/cost appends — which only
 * make sense alongside the context-window render pi performs).
 *
 * Rehydration: when the store reports pruned payloads, re-read the session
 * file FIRST (the pruned region renders as blank otherwise), render, then
 * re-prune so the store does not keep a second copy of the old text.
 */
export function planFullTranscriptRender(
  store: SessionStoreLike | undefined,
  fallbackEntries: BranchEntry[],
): { entries: BranchEntry[]; rehydrated: boolean } {
  const branch =
    store && typeof store.getBranch === "function" ? store.getBranch() : null;
  const usable = Array.isArray(branch) && branch.length > 0 ? branch : null;
  if (!usable) return { entries: fallbackEntries, rehydrated: false };
  const wasPruned = (store?._lcPruned ?? 0) > 0;
  if (wasPruned && typeof store?._lcRehydrate === "function") {
    try {
      store._lcRehydrate();
    } catch {
      // rehydration failed (file unreadable): render what we have —
      // the pruned region shows blanks, which beats losing the render.
      return { entries: usable, rehydrated: false };
    }
    return { entries: usable, rehydrated: true };
  }
  return { entries: usable, rehydrated: false };
}

/** Re-prune after a rehydrated full render (best-effort, never throws). */
export function repruneAfterFullRender(
  store: SessionStoreLike | undefined,
): void {
  if (!store || typeof store._lcPruneBeforeCompaction !== "function") return;
  try {
    const compaction = newestCompaction(store.getBranch?.() ?? []);
    if (!compaction) return;
    // A synthetic/unknown keep id prunes everything before the compaction
    // entry — the pruning patch already implements that fallback.
    store._lcPruneBeforeCompaction(compaction.firstKeptEntryId ?? "");
  } catch {
    // pruning is an optimization; its failure must not break rendering.
  }
}

/**
 * Install the patch on an InteractiveMode-shaped prototype. Idempotent via
 * a marker property. The guard that suppresses the compaction handler's
 * duplicate summary/cost is armed SYNCHRONOUSLY after each bulk render and
 * released on the next microtask — the compaction_end handler appends its
 * own summary and cost notice immediately after the synchronous render,
 * in the same turn of the event loop.
 */
export function installFullTranscriptPatch(
  proto: Record<string, unknown>,
  patch: FullTranscriptPatch,
): boolean {
  if (proto.__littleCoderFullTranscript) return false;
  proto.__littleCoderFullTranscript = true;

  type Method = (this: unknown, ...args: unknown[]) => unknown;
  const origRender = proto.renderSessionEntries as Method | undefined;
  if (typeof origRender !== "function") return false;
  const origAddMessage = proto.addMessageToChat as Method | undefined;
  const origAddCostNotice = proto.addCompactionCostNotice as Method | undefined;

  proto.renderSessionEntries = function (
    this: InteractiveLike & { _lcSkipCompactionAppends?: boolean },
    entries: unknown,
    options?: unknown,
  ) {
    const useFull = patch.enabled();
    const plan = useFull
      ? planFullTranscriptRender(this.sessionManager, entries as BranchEntry[])
      : { entries: entries as BranchEntry[], rehydrated: false };
    // Arm the guard AFTER the original render: renderSessionItems itself
    // appends items through addMessageToChat during the render, and those
    // must pass through untouched.
    const result = origRender!.call(this, plan.entries, options);
    if (plan.rehydrated) repruneAfterFullRender(this.sessionManager);
    this._lcSkipCompactionAppends = true;
    queueMicrotask(() => {
      this._lcSkipCompactionAppends = false;
    });
    return result;
  };

  if (typeof origAddMessage === "function") {
    proto.addMessageToChat = function (
      this: { _lcSkipCompactionAppends?: boolean },
      ...args: [unknown, unknown?]
    ) {
      if (this._lcSkipCompactionAppends && patch.isCompactionSummary(args[0]))
        return undefined;
      return origAddMessage!.call(this, ...args);
    };
  }
  if (typeof origAddCostNotice === "function") {
    proto.addCompactionCostNotice = function (
      this: { _lcSkipCompactionAppends?: boolean },
      notice: unknown,
    ) {
      if (this._lcSkipCompactionAppends) return undefined;
      return origAddCostNotice!.call(this, notice);
    };
  }
  return true;
}

// ── pi's own surface ─────────────────────────────────────────────────────

/** pi's compaction summary message shape (core/messages.ts). */
function isCompactionSummaryMessage(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { role?: unknown }).role === "compactionSummary"
  );
}

let enabled = true;

function readEnabled(cwd: string): boolean {
  try {
    const resolved = resolveLittleCoderSettings(cwd);
    const trusted = cwd
      ? isProjectTrustedFailClosed(cwd, resolved.defaultProjectTrust)
      : false;
    const value = resolveKey(resolved, "full_transcript", trusted);
    // strict boolean only; any other shape fails open to ON (the default).
    return value !== false;
  } catch {
    return true;
  }
}

export default function (pi: ExtensionAPI) {
  installFullTranscriptPatch(
    InteractiveMode.prototype as unknown as Record<string, unknown>,
    {
      enabled: () => enabled,
      isCompactionSummary: isCompactionSummaryMessage,
    },
  );

  pi.on("session_start", (event, ctx) => {
    enabled = readEnabled(ctx.cwd);
  });
}
