/**
 * little-coder web-UI (owner process + fleet state + attached-TUI ops).
 *
 * See plans/webui-implementation-plan-v2.md for the full design. P1:
 *   - registers this TUI process as a fleet member on session_start and
 *     keeps its sessionFile/sessionName fresh (5 s refresh tick);
 *   - owns the shared state file at <agentDir>/little-coder-webui.json
 *     (all reads/writes under the shared proper-lockfile lock);
 *   - when `little_coder.web_ui` is enabled and no live owner exists,
 *     claims ownership (tie-break: oldest startedAt, then lower pid, decided
 *     inside ONE locked read) and serves the resolved loopback port (default
 *     http://127.0.0.1:15151; WEBUI_PORT / little_coder.web_ui_port override);
 *   - `/web-ui on|off|status` and `/web-ui-dirs add|rm|list` commands;
 *   - the 500 ms ops poll for attached-TUI members (send/abort/compact),
 *     dispatched via the retained session-start context;
 *   - never releases ownership on shutdown — death-driven reaping is the
 *     successor path (a /quit owner is reaped by the next tick of a
 *     survivor, ≤ ~5-10 s).
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  assertOwner,
  claimOwnerIfWinner,
  getWebUiPort,
  listSessionsForCwd,
  popMyOps,
  readMembers,
  readWebUiPasswordHashCached,
  readWebUiSetting,
  readWebUiState,
  registerMember,
  releaseOwner,
  removeMember,
} from "../_shared/webui-state.mjs";
import { pidAlive } from "../_shared/concurrency.mjs";
import { subagentParentPid } from "../_shared/webui-parent-pid.mjs";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startWebUiServer, type WebUiServerHandle } from "./server.mjs";
import { createOwnerControls, type OwnerControls } from "./owner-controls.ts";
import { createRpcChildManager, type RpcChildManager } from "./rpc-children.ts";
import { createDirWhitelist } from "./web-ui-dirs.ts";
import { registerWebUiCommands } from "./commands.ts";
import {
  delegationDir,
  newestWorkflowRunMarkerMeta,
} from "../_shared/delegation-log.js";
import {
  areProjectAgentsTrusted,
  discoverAgentCatalog,
  projectAgentsDirFor,
  readSettings,
  redactProjectAgents,
} from "../subagent/api.ts";

const WWW_DIR = join(dirname(fileURLToPath(import.meta.url)), "www");

/**
 * Resolve the NEWEST WORKFLOW run-state marker for a web-UI child — the
 * `workflowRunStatus` callback for the server's `workflow.status` op (the
 * dashboard's run-status strip polls it ~1/s while a workflow child pane is
 * open).
 *
 * The runId is minted INSIDE the child process, so the server (plain .mjs —
 * it cannot import this TS module's delegation-log) learns the marker path
 * through this callback: child session id → per-session sidecar dir →
 * newest `<runId>/state.json` whose `command` is "workflow" (pipeline runs
 * share the same dir shape and must not light up the workflow strip).
 * Delegates to the shared two-phase `newestWorkflowRunMarkerMeta` helper
 * (delegation-log.ts): stat-only candidate pass, then newest-mtime-first
 * read + parse.
 *
 * Both per-poll costs are cached (the strip polls ~1/s):
 *   - the child's session id is IMMUTABLE for the child's lifetime, so it
 *     is resolved via `mgr.getSessionId` at most once per (manager
 *     instance, child) — a hit skips the stdio `get_state` RPC entirely;
 *   - the marker read is mtime-gated per delegation dir (see
 *     markerMetaCache): an idle pane costs one `statSync(dir)` per poll;
 *     an active run costs one dir stat + one stat/read/parse of the single
 *     winning marker.
 *
 * NEVER throws: any failure (child gone, no session yet, unreadable dir)
 * resolves to null and the strip shows "no run detected".
 */

/**
 * Per-(manager, child) session-id cache for resolveWorkflowRunState.
 * WeakMap keyed by the manager INSTANCE: child ids are per-manager, so a
 * new RpcChildManager after an ownership restart gets a fresh map (reusing
 * an old manager's entries would alias ids across managers) — and a GC'd
 * manager collects its map with it (no leak, no manual invalidation).
 */
const sessionIdCache = new WeakMap<object, Map<number, string>>();

/**
 * Per-delegation-dir marker cache for the ~1/s poll (see
 * resolveWorkflowRunState for the gate). Invariant: `latestPath !== null`
 * iff `value !== null`. Soundness of the "no winner cached" fast path: a
 * NEW run marker always mints a FRESH `<runId>/` subdir (the runner mints
 * a new runId per run, including /workflow-resume; writeRunState mkdirs it
 * on first write) — which changes the dir's mtime, so any new marker
 * forces a full rescan. Only in-place rewrites of an EXISTING winner can
 * happen without a dir-mtime change, and those are caught by the winner
 * stat below.
 */
const markerMetaCache = new Map<
  string,
  {
    dirMtimeMs: number;
    latestPath: string | null;
    latestMtimeMs: number | null;
    value: Record<string, unknown> | null;
  }
>();

/**
 * The child's session id, resolved at most once per (manager, child):
 * immutable for the child's lifetime, so a cache hit skips the stdio
 * `get_state` RPC. Transient non-string / empty answers (child not ready
 * yet, or already dead) are NOT cached — the next poll retries.
 */
async function cachedSessionId(
  mgr: Pick<RpcChildManager, "getSessionId">,
  childId: number,
): Promise<unknown> {
  let byChild = sessionIdCache.get(mgr);
  const hit = byChild?.get(childId);
  if (hit !== undefined) return hit;
  const raw = await mgr.getSessionId(childId);
  if (typeof raw === "string" && raw.length > 0) {
    byChild ??= new Map();
    sessionIdCache.set(mgr, byChild);
    byChild.set(childId, raw);
  }
  return raw;
}

/**
 * mtime-gated read of the newest workflow marker under `dir` (cache shape:
 * see markerMetaCache):
 *   - dir mtime unchanged AND a winner was cached: stat the winner — same
 *     mtime → return the cached parse with ZERO further reads; moved →
 *     read + parse ONLY that one file;
 *   - dir mtime unchanged AND no winner was cached → return null without
 *     scanning (sound: any new marker means a new `<runId>/` subdir → the
 *     dir mtime would have moved);
 *   - otherwise (first poll for this dir, or the dir changed) → the full
 *     two-phase scan via newestWorkflowRunMarkerMeta.
 * `statSync(dir)` THROWS when the dir is missing — resolveWorkflowRunState's
 * catch turns that into null and drops this dir's cache entry (the next
 * poll rescans from a fresh stat). A vanished / rewritten winner marker is
 * NOT an error: the code below falls through to a full scan, which may
 * surface an OLDER run's marker.
 */
function latestWorkflowMarker(dir: string): Record<string, unknown> | null {
  const dirMtimeMs = statSync(dir).mtimeMs;
  const hit = markerMetaCache.get(dir);
  if (hit && hit.dirMtimeMs === dirMtimeMs) {
    if (hit.latestPath === null) return hit.value; // null — sound, see JSDoc
    let winnerSt: Stats | null;
    try {
      winnerSt = statSync(hit.latestPath);
    } catch {
      winnerSt = null; // winner vanished since the last scan → rescan
    }
    if (winnerSt && winnerSt.mtimeMs === hit.latestMtimeMs) return hit.value;
    if (winnerSt) {
      // Rewritten in place (a live run updates its own state.json): read
      // + parse only that one file.
      const data = readWorkflowMarkerFile(hit.latestPath);
      if (data !== null) {
        markerMetaCache.set(dir, {
          ...hit,
          latestMtimeMs: winnerSt.mtimeMs,
          value: data,
        });
        return data;
      }
    }
    // Shape check failed (mid-write / overwritten) or the winner vanished
    // → fall through to a full scan.
  }
  const meta = newestWorkflowRunMarkerMeta(dir);
  markerMetaCache.set(dir, {
    dirMtimeMs,
    latestPath: meta.path,
    latestMtimeMs: meta.mtimeMs,
    value: meta.value,
  });
  return meta.value;
}

/**
 * Read + parse ONE run-state marker path; null unless it parses to a
 * non-array object with `command === "workflow"` (the same winner check
 * the full scan applies). A vanished / mid-write / overwritten file
 * resolves to null (never throws) — the caller then falls through to a
 * full scan, which decides what, if anything, is the newest workflow.
 */
function readWorkflowMarkerFile(path: string): Record<string, unknown> | null {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
  if (
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).command === "workflow"
  ) {
    return data as Record<string, unknown>;
  }
  return null;
}

export async function resolveWorkflowRunState(
  mgr: Pick<RpcChildManager, "getSessionId"> | null,
  childId: number,
): Promise<Record<string, unknown> | null> {
  let dir: string | undefined;
  try {
    if (!mgr) return null;
    const sessionId = await cachedSessionId(mgr, childId);
    if (typeof sessionId !== "string" || sessionId.length === 0) return null;
    dir = delegationDir(sessionId);
    if (!dir) return null;
    return latestWorkflowMarker(dir);
  } catch {
    // The dir (or the winning marker) may have vanished since the last
    // poll: drop this dir's cache entry so the next poll rescans from a
    // fresh stat instead of trusting stale mtimes.
    if (dir) markerMetaCache.delete(dir);
    return null;
  }
}

const STARTED_AT = Date.now();
/**
 * Per-process instance token (minted ONCE at extension load — per PROCESS,
 * not per session): rides my member entry + owner claim, is validated at
 * op delivery (queueOp/popMyOps) and by the tailer sync (fleet-bridge),
 * and is passed to web children via LITTLE_CODER_OWNER_TOKEN so a child can
 * tell "my owner renewed late" from "my owner's pid was recycled". See the
 * header comment of _shared/webui-state.mjs.
 */
export const MY_MEMBER_TOKEN = randomUUID();
/** Owner tick interval (ms). A3 timing invariant (tested in index.test.ts):
 *  OWNER_MISMATCH_GRACE * TICK_MS === MAX_OWNER_AGE_MS (6 * 5000 = 30000). */
export const TICK_MS = 5_000;
/** Consecutive owner-mismatch ticks before a web child concludes its owner's
 *  pid was reused and shuts down. Part of the A3 timing invariant above. */
export const OWNER_MISMATCH_GRACE = 6;
const OPS_POLL_MS = 500;
const HEALTH_TIMEOUT_MS = 500;
/** Consecutive failed health probes before the server is closed+restarted. */
const HEALTH_PROBE_FAILURES = 3;

/** True when this process is an RPC member spawned BY the web-UI. */
function isWebChild(): boolean {
  return process.env.LITTLE_CODER_WEB_CHILD === "1";
}

function webChildOwnerPid(): number | undefined {
  const n = Number(process.env.LITTLE_CODER_OWNER_PID ?? 0);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** The owner's instance token, set by the owner at spawn (new owners only;
 *  undefined for children of legacy owners — the token check then falls
 *  back to the pid-only rule). */
function webChildOwnerToken(): string | undefined {
  const t = process.env.LITTLE_CODER_OWNER_TOKEN;
  return typeof t === "string" && t.length > 0 ? t : undefined;
}

async function healthCheck(port: number, ownerPid: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const body = (await res.json()) as { ok?: boolean; ownerPid?: number };
    return body.ok === true && body.ownerPid === ownerPid;
  } catch {
    return false;
  }
}

export default function (pi: ExtensionAPI) {
  const webChild = isWebChild();
  // Subagent processes are NOT exempted any more: they register as fleet
  // members (so the dashboard can show them) but keep their real mode
  // ("print") — owner election only considers mode "tui" members (see
  // claimOwnerIfWinner), and the tick guard below stops them before the
  // ops poll / server / owner paths. webChild and subagent are mutually
  // exclusive spawn paths; webChild wins if both were ever set.
  const subagent = !webChild && isSubagentProcess();
  const childOwnerPid = webChild ? webChildOwnerPid() : undefined;
  const childOwnerToken = webChild ? webChildOwnerToken() : undefined;

  let retainedCtx: ExtensionContext | null = null;
  let mode: "tui" | "rpc" | "json" | "print" | null = null;
  let server: WebUiServerHandle | null = null;
  let isOwner = false;
  let tickTimer: NodeJS.Timeout | null = null;
  let opsTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  // R3 (pid-reuse): consecutive ticks where the owner pid is ALIVE but
  // the state file no longer records it as owner (pid reused by an
  // unrelated process). Grace = 6 consecutive ticks (30 s — one full
  // owner-staleness window), riding out election gaps where owner is
  // briefly null during failover.
  let ownerMismatchStreak = 0;
  let activeRpcMgr: RpcChildManager | null = null;
  let activeOwnerControls: OwnerControls | null = null;
  let tickRunning = false;
  let unhealthyStreak = 0;
  // Single shared whitelist instance: the command handlers AND the owner
  // server operate on the same object, so the allowlist never drifts.
  const whitelist = createDirWhitelist();

  /** Bind failed: probe /health to identify the squatter and notify with
   *  its pid; fetch failure (refused/wedged/timeout) → generic message +
   *  lsof hint. Called on EVERY consecutive bind failure — the old
   *  one-shot latch went silent after the first failure, leaving a wedged
   *  owner squatting the port a permanent, un-surfaced outage. */
  async function notifyPortBusy(): Promise<void> {
    // The resolved port (env/settings override aware) — the message must
    // name the port the owner actually tried to bind.
    const port = getWebUiPort();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(750),
      });
      const body = (await res.json()) as { ownerPid?: number };
      if (typeof body.ownerPid === "number") {
        notify(
          `web-UI: port ${port} busy — held by pid ${body.ownerPid} (the recorded owner is stale; kill it or use /web-ui force-release; lsof -i :${port})`,
          "warning",
        );
        return;
      }
    } catch {
      // no /health answer — generic message below
    }
    notify(
      `web-UI: port ${port} is busy — not owning the server (lsof -i :${port} to find the holder)`,
      "warning",
    );
  }

  const notify = (message: string, type?: "info" | "warning" | "error") => {
    if (!retainedCtx?.hasUI) return;
    try {
      retainedCtx.ui.notify(message, type ?? "info");
    } catch {
      // notify must never break a tick
    }
  };

  const myMemberFields = () => {
    const sm = retainedCtx?.sessionManager;
    const sessionFile = sm?.getSessionFile();
    const sessionName = sm?.getSessionName();
    // A4: the launcher sets LITTLE_CODER_WEB_CHILD_ID on web-UI children;
    // include it only when it parses to a positive integer (the owner uses
    // it to correlate manager children ↔ grandchild pids unambiguously).
    const wcid = Number(process.env.LITTLE_CODER_WEB_CHILD_ID ?? 0);
    // Hoisted (finding 8): the old spread called subagentParentPid() TWICE
    // per myMemberFields() (condition + value). The helper memoizes, so
    // this was only wasted calls — but the single call is the point of the
    // memo, and the double call made that invisible at the call site.
    const parentPid = subagent ? subagentParentPid() : undefined;
    return {
      pid: process.pid,
      startedAt: STARTED_AT,
      cwd: retainedCtx?.cwd ?? process.cwd(),
      // Subagent members register as "print" UNCONDITIONALLY: the real
      // subagent runner hardcodes `--mode json` (subagent tool runner), so
      // a non-print subagent mode must NOT be coerced to "tui" — "tui"
      // would make them owner-election candidates. Election filters on
      // mode === "tui", so "print" is display-only (findings 1+2).
      mode: webChild ? "web-rpc" : subagent ? "print" : "tui",
      // Per-process instance token (see MY_MEMBER_TOKEN): persists in the
      // member entry; a same-pid re-registration under a foreign token
      // (recycled pid) replaces the entry wholesale instead of merging.
      token: MY_MEMBER_TOKEN,
      ...(childOwnerPid ? { parentPid: childOwnerPid } : {}),
      // Subagent: flag for the UI's grouping + best-effort grandparent pid
      // (parent pi runtime — the direct parent is the launcher wrapper).
      // Omitted when unresolvable (non-Linux / procfs unavailable): the UI
      // then shows the subagent as a standalone card. Memoized in the
      // helper — the grandparent pid is constant for this process's life.
      ...(subagent
        ? {
            subagent: true,
            ...(parentPid !== undefined ? { parentPid } : {}),
          }
        : {}),
      ...(Number.isInteger(wcid) && wcid > 0 ? { webChildId: wcid } : {}),
      ...(sessionFile ? { sessionFile } : {}),
      ...(sessionName ? { sessionName } : {}),
    };
  };

  /** One full 5 s pass: setting gate → member refresh → election → server.
   *  Never runs two passes concurrently (interval + session_start + command
   *  handlers all invoke tick; concurrent passes would race on
   *  server/isOwner). */
  async function tick(): Promise<void> {
    if (shuttingDown || tickRunning) return;
    tickRunning = true;
    try {
      // Orphan cleanup: a web-UI child whose owner died lives forever
      // otherwise. Checked BEFORE the setting gate so it runs even if the
      // setting flips off in the meantime. shutdown() is terminal.
      //
      // Fast path: the owner pid is genuinely dead → shut down now
      // (unchanged).
      if (webChild && childOwnerPid !== undefined && !pidAlive(childOwnerPid)) {
        ownerMismatchStreak = 0; // the fast path takes over
        notify(
          "web-UI: owner process is gone — exiting this web-UI child",
          "warning",
        );
        // In pi RPC mode ctx.shutdown() NEVER exits the process without
        // further RPC traffic — the child would linger as a zombie holding
        // its concurrency slot. A hard exit is the reliable terminal path.
        // (Finding 8: nothing runs after exit() — in particular no
        // removeMember — so this child's member entry stays in the state
        // file. That is BY DESIGN: dead-pid reaping self-heals it on the
        // next live member's registerMember (≤ one 5 s tick), and an
        // unclean half-write after a terminal exit would be worse.)
        process.exit(0);
      }
      // Slow path: the owner pid is ALIVE but the state file no longer
      // records it as owner. pidAlive alone can't tell "the real owner
      // renewed late" from "the owner was SIGKILLed and its pid was
      // REUSED by an unrelated process" — the reused pid keeps this child
      // alive forever (the new owner's manager has no record of it, so
      // the H6 grandchild sweep can't reach it either). The owner entry
      // is renewed every 5 s by the live owner (MAX_OWNER_AGE_MS 30 s
      // staleness), so a stale/mismatched entry means the recorded owner
      // is no longer actively owning. The INSTANCE TOKEN closes the one
      // case the pid check alone can't see: the owner's pid reused by ANOTHER
      // little-coder instance that re-claimed — the pid still matches, but
      // the owner entry's token (or its absence) does not match the one my
      // owner set at spawn. (childOwnerToken undefined = legacy owner →
      // pid-only rule, unchanged.) NOTE: a brief ownerless fleet is NOT an
      // orphan — the grace window (OWNER_MISMATCH_GRACE consecutive ticks,
      // one full staleness window) rides out election gaps where owner is
      // briefly null during failover. Only pid-reuse is the accepted-risk
      // case this check closes.
      if (webChild && childOwnerPid !== undefined) {
        const ownerRec = readWebUiState()?.owner;
        const ownerMatches =
          ownerRec?.pid === childOwnerPid &&
          (childOwnerToken === undefined ||
            (ownerRec !== undefined && ownerRec.token === childOwnerToken));
        if (ownerMatches) {
          ownerMismatchStreak = 0;
        } else {
          ownerMismatchStreak += 1;
          if (ownerMismatchStreak >= OWNER_MISMATCH_GRACE) {
            notify(
              "web-UI: recorded owner is stale (pid reuse suspected) — exiting this web-UI child",
              "warning",
            );
            // Hard exit — same reason as the fast path above: in RPC mode
            // ctx.shutdown() does not terminate the process.
            process.exit(0);
          }
        }
      }
      const enabled = readWebUiSetting();
      if (!enabled) {
        await stopAll(true);
        return;
      }

      // Enabled: keep my membership fresh (TUI, web children, subagents).
      await registerMember(myMemberFields());

      // INVARIANT (finding 1 — the old guard was a no-op for subagents):
      // web children, subagents, and non-tui members ONLY refresh
      // membership above — they NEVER run the ops poll, the HTTP server,
      // or the owner election below. The old form `webChild ||
      // (mode !== "tui" && !subagent)` let a non-print subagent fall
      // through to claimOwnerIfWinner (PoC-confirmed: a subagent won the
      // owner slot). Owner election's mode === "tui" filter is the
      // backstop, but a subagent must not even reach the election path.
      if (webChild || subagent || mode !== "tui") return;
      if (!opsTimer) {
        opsTimer = setInterval(() => void opsPoll(), OPS_POLL_MS);
        opsTimer.unref?.();
      }

      if (isOwner) {
        // Join manager child ↔ grandchild pid by the child's UNIQUE id (A4):
        // the manager matches a live child by `c.id === childId` (exact match,
        // first registration wins — see rpc-children.ts). A member without
        // webChildId (an OLD-version child) passes null → manager no-op, so
        // the H6 orphan sweep simply can't reach that grandchild (documented,
        // accepted).
        // Replaces the old cwd match: two children in the SAME allowed dir
        // (legal) cross-attributed, and the H6 sweep could SIGKILL the
        // wrong live session. Cheap: one readMembers() + a small loop, once
        // per 5 s tick.
        for (const m of readMembers()) {
          if (
            m.mode === "web-rpc" &&
            typeof m.pid === "number" &&
            typeof m.cwd === "string" &&
            // Cross-manager child-id reuse guard: manager ids restart at 1
            // per manager instance, so after an owner failover a LINGERING
            // old-owner member (reaped within ~5-10 s) reporting
            // webChildId 1 would be attributed to the NEW manager's child
            // #1 (first-registration-wins, exact id match) and the H6
            // sweep could SIGTERM the wrong grandchild. Old-owner
            // children report the OLD owner's pid; our own children report
            // this owner's pid. (The full fix — instance-unique join
            // tokens — is a tracked follow-up.)
            m.parentPid === process.pid
          ) {
            activeRpcMgr?.noteRuntimePid(
              typeof m.webChildId === "number" ? m.webChildId : null,
              m.pid,
            );
          }
        }
        // Self-heal: health-probe, restart the server if needed, re-assert.
        // Require HEALTH_PROBE_FAILURES consecutive failures before closing:
        // a single flaky 500 ms probe must not close the server (which used
        // to SIGTERM every spawned RPC child on rebind).
        const healthy = server
          ? await healthCheck(getWebUiPort(), process.pid)
          : false;
        if (healthy) {
          unhealthyStreak = 0;
        } else {
          unhealthyStreak += 1;
          if (unhealthyStreak >= HEALTH_PROBE_FAILURES && server) {
            server.close();
            server = null;
            unhealthyStreak = 0;
          }
        }
        if (!server) {
          try {
            server = await startServer();
          } catch {
            server = null;
          }
        }
        if (server) {
          const res = await assertOwner(
            process.pid,
            STARTED_AT,
            MY_MEMBER_TOKEN,
          );
          if (res.ok) {
            // assertOwner renewed our entry in place (already-owner) or
            // re-claimed it when the owner slot was null (e.g. after a
            // force-release) — either way we own it.
            isOwner = true;
          } else if (res.reason === "owner-live") {
            // WE LOST OWNERSHIP to a live claim: our renewedAt aged out
            // (stale re-claim by another member) or a force-release let a
            // new claim land. Step down: closing our server + SIGTERMing
            // our children frees the port for the winning claimant (the
            // children's owner-liveness tick would orphan-kill them anyway).
            await stopAll(false);
            isOwner = false;
          }
        } else {
          // Bind failed (foreign squatter): never hold ownership without a
          // server — release so a successor can claim+bind next tick.
          // Re-notify on EVERY consecutive failure (no one-shot latch):
          // a wedged owner squatting the port is a permanent outage and
          // must keep surfacing in the terminal, with the holder's pid
          // when /health answers.
          await releaseOwner(process.pid);
          isOwner = false;
          await notifyPortBusy();
        }
        return;
      }

      // Not the owner: claim when I am the winner (no live owner + oldest
      // startedAt / lower pid). On a win, bind the server FIRST-class: a
      // failed bind releases the claim this tick (retried next tick).
      //
      // m4 (/web-ui off race): the off command's stopAll can land in the
      // await gaps between the setting read at the top of this tick and
      // this election — without the re-read, a stale tick would re-claim +
      // rebind after the user disabled the feature. Re-read the setting
      // synchronously (one cheap read) right before the claim: if it
      // flipped off, the off command owns the shutdown and this tick
      // backs off. Residual exposure (an off landing between a won
      // election and the bind) is bounded by one 5 s tick — the off
      // command's stopAll is the source of truth and the next tick's
      // top-of-tick disabled path self-stops.
      if (!readWebUiSetting()) return;
      const claim = await claimOwnerIfWinner(
        process.pid,
        STARTED_AT,
        MY_MEMBER_TOKEN,
      );
      if (!claim.ok) return;
      try {
        server = await startServer();
        isOwner = true;
      } catch {
        await releaseOwner(process.pid);
        isOwner = false;
        await notifyPortBusy();
      }
    } finally {
      tickRunning = false;
    }
  }

  function ensureTick(): void {
    if (tickTimer) return;
    tickTimer = setInterval(() => void tick(), TICK_MS);
    tickTimer.unref?.();
  }

  function stopOpsPoll(): void {
    if (opsTimer) {
      clearInterval(opsTimer);
      opsTimer = null;
    }
  }

  /** Stop everything: ops poll, server, RPC children + controls. When
   *  `releaseOwnership` is true and this process owns it, the owner entry
   *  is released so a successor can claim immediately; when the server is
   *  closed while owning, `isOwner` is always cleared. */
  async function stopAll(releaseOwnership: boolean): Promise<void> {
    stopOpsPoll();
    if (server) {
      server.close();
      server = null;
    }
    if (activeRpcMgr) {
      try {
        activeRpcMgr.close();
      } catch {
        // ignore
      }
      activeRpcMgr = null;
      activeOwnerControls = null;
    }
    if (isOwner) {
      // Accepted race: a concurrent tick() may re-claim ownership in the gap
      // before releaseOwner lands; it self-heals within one 5 s tick. Do NOT
      // "fix" this by reordering/adding a lock — that inverts the lock.
      if (releaseOwnership) await releaseOwner(process.pid);
      isOwner = false;
    }
  }

  /** Bind the owner server with the P3 control surface + RPC child manager.
   *  Reuses the existing manager/controls when present — a rebind after a
   *  flaky health probe must NOT SIGTERM the spawned children. Only
   *  stopAll() clears them. */
  async function startServer(): Promise<WebUiServerHandle> {
    activeOwnerControls ??= createOwnerControls(pi, () => retainedCtx);
    activeRpcMgr ??= createRpcChildManager({
      listAllowedDirs: () => whitelist.list(),
      listSessionsForCwd: (cwd) => listSessionsForCwd(cwd),
      // Spawned children learn my instance token (LITTLE_CODER_OWNER_TOKEN)
      // so their owner-liveness check survives an owner pid reuse by
      // ANOTHER little-coder instance (pid match alone can't see it).
      ownerToken: MY_MEMBER_TOKEN,
    });
    return startWebUiServer({
      // The resolved port (WEBUI_PORT env / little_coder.web_ui_port /
      // default 15151) — the health probes and port-busy messages above
      // all key off the same getWebUiPort(), so bind, banner, and lsof
      // hint must all agree.
      port: getWebUiPort(),
      staticDir: WWW_DIR,
      ownerControls: activeOwnerControls,
      rpcMgr: activeRpcMgr,
      // Arity/`this`-safe wrappers (the server just calls fn(dir)).
      addAllowedDir: (dir: string) => whitelist.add(dir),
      removeAllowedDir: (dir: string) => whitelist.remove(dir),
      // Workflow ops: the agent catalog for the editor's subagent node
      // inspector (the TS extension tree — server.mjs is plain ESM). The
      // editor only needs identity + defaults, so the heavy fields
      // (systemPrompt, filePath, tools) stay out of the HTTP payload.
      // Project-agent DESCRIPTIONS are redacted for an untrusted repo —
      // the SAME policy + shared placeholder string the subagent tool
      // applies (the repo writes the description, so an untrusted one must
      // not leak into the dashboard). readSettings is mtime/size-gated,
      // and is skipped entirely when the catalog has no project agents.
      workflowAgents: (cwd: string) => {
        const catalog = discoverAgentCatalog(cwd);
        const dir = projectAgentsDirFor(catalog);
        const agents = redactProjectAgents(
          catalog,
          dir ? areProjectAgentsTrusted(readSettings(), dir) : true,
        );
        return agents.map((a) => ({
          name: a.name,
          description: a.description,
          source: a.source,
          ...(a.model ? { model: a.model } : {}),
          ...(a.thinking ? { thinking: a.thinking } : {}),
        }));
      },
      // Workflow ops: newest workflow run-state marker for a child (the
      // run-status strip). activeRpcMgr is assigned by the `??=` above
      // before this server exists; stopAll() may null it later — the
      // helper then just returns null.
      workflowRunStatus: (childId: number) =>
        resolveWorkflowRunState(activeRpcMgr, childId),
      // Lazy: the server consults this per request (when a password is set),
      // so /web-ui-password set/clear applies without a server restart.
      // The CACHED reader (P1): re-checks the settings file's mtimeMs+size
      // cheaply per request instead of synchronously reading + JSON.parsing
      // the whole global settings file on every request; a set/clear changes
      // mtimeMs so the next request re-reads (the lazy contract is preserved).
      getPasswordHash: () => readWebUiPasswordHashCached(),
    });
  }

  /** The 500 ms attached-TUI ops poll (never throws into the interval).
   *  Worst-case op delivery latency is 500 ms — acceptable for a local
   *  dashboard — and the doubled period halves the state-file read rate
   *  on every TUI member process. */
  async function opsPoll(): Promise<void> {
    if (shuttingDown) return;
    try {
      const res = await popMyOps(process.pid, MY_MEMBER_TOKEN);
      if (!res.ok) return;
      for (const op of res.ops) {
        if (op.op === "send") {
          if (
            typeof op.text === "string" &&
            op.text.trimStart().startsWith("/")
          ) {
            // Defense-in-depth (rule 6): the server refuses slash sends at
            // enqueue; this closes a direct write to the shared ops-queue file.
            continue;
          }
          if (typeof op.text === "string" && op.text) {
            const deliverAs =
              op.deliverAs === "steer" || op.deliverAs === "followUp"
                ? op.deliverAs
                : undefined;
            try {
              pi.sendUserMessage(
                op.text,
                deliverAs ? { deliverAs } : undefined,
              );
            } catch (err) {
              notify(
                `web-UI: failed to deliver queued message: ${String(err)}`,
                "error",
              );
            }
          }
        } else if (op.op === "abort") {
          try {
            retainedCtx?.abort();
          } catch {
            // abort on a finished turn is a no-op
          }
        } else if (op.op === "compact") {
          try {
            retainedCtx?.compact();
          } catch {
            notify("web-UI: compact failed (see terminal)", "warning");
          }
        }
        // unknown op types are dropped
      }
    } catch {
      // a poll error must never kill the timer
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    retainedCtx = ctx;
    mode = ctx.mode;
    // json: no presence. tui + web children + subagents register (a
    // subagent's "print" mode passes so it appears in the fleet; the tick
    // guard keeps it out of the ops poll / server / owner paths).
    if (ctx.mode !== "tui" && !webChild && !subagent) return;
    ensureTick();
    void tick(); // immediate first pass (register + election ≤ 1 tick)
  });

  pi.on("session_shutdown", async (event) => {
    if (event.reason !== "quit") {
      // In-process session replacement (/new, /resume, /fork, /reload): pi
      // keeps the SAME registered extension instances — the resource-loader
      // caches extensionsResult and _buildRuntime rebinds them into the new
      // session's ExtensionRunner — so our closure state (the shuttingDown
      // latch, the server, the RPC child manager) SURVIVES. Latching +
      // stopAll here would kill the whole fleet dashboard with no recovery
      // (tick/opsPoll latched off, owner HTTP server closed, every web-UI
      // child SIGTERM'd, ownership never released). Do NOTHING: the new
      // session's session_start re-registers this member with the NEW
      // sessionFile, and the fleet-bridge tailer re-keys on a changed
      // sessionFile (see fleet-bridge.mjs header) so the open pane follows
      // automatically. The old retained ctx becomes stale; opsPoll picks up
      // the new one on the next session_start.
      return;
    }
    shuttingDown = true;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    await stopAll(false);
    // Ownership is intentionally NOT released: death-driven reaping is the
    // successor path (plan §3.1).
    await removeMember(process.pid);
  });

  // ── commands ─────────────────────────────────────────────────────────────

  /** Notify for command handlers: prefer the live command ctx, fall back
   *  to the retained session ctx. */
  const note =
    (ctx: ExtensionCommandContext) =>
    (message: string, type?: "info" | "warning" | "error") => {
      if (ctx?.hasUI) {
        try {
          ctx.ui.notify(message, type ?? "info");
          return;
        } catch {
          // fall through to the retained ctx
        }
      }
      notify(message, type);
    };

  // Subagents keep the fleet handlers (member registration + cleanup) but
  // register NO commands: a print-mode subagent has no user typing in it,
  // and /web-ui* there would be pure noise.
  if (!subagent) {
    registerWebUiCommands(pi, { note, tick, stopAll, whitelist });
  }
}
