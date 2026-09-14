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
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startWebUiServer, type WebUiServerHandle } from "./server.mjs";
import { createOwnerControls, type OwnerControls } from "./owner-controls.ts";
import { createRpcChildManager, type RpcChildManager } from "./rpc-children.ts";
import { createDirWhitelist } from "./web-ui-dirs.ts";
import { registerWebUiCommands } from "./commands.ts";

const WWW_DIR = join(dirname(fileURLToPath(import.meta.url)), "www");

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

function isSubagent(): boolean {
  return Boolean(
    process.env.LITTLE_CODER_SUBAGENT || process.env.PI_SUBAGENT_DEPTH,
  );
}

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
  // Subagent spawns are exempted: no member entry, no election, no server.
  if (isSubagent()) return;

  const webChild = isWebChild();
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
    return {
      pid: process.pid,
      startedAt: STARTED_AT,
      cwd: retainedCtx?.cwd ?? process.cwd(),
      mode: (webChild ? "web-rpc" : "tui") as "tui" | "web-rpc",
      // Per-process instance token (see MY_MEMBER_TOKEN): persists in the
      // member entry; a same-pid re-registration under a foreign token
      // (recycled pid) replaces the entry wholesale instead of merging.
      token: MY_MEMBER_TOKEN,
      ...(childOwnerPid ? { parentPid: childOwnerPid } : {}),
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
          "web-UI: owner process is gone — shutting down this web-UI child",
          "warning",
        );
        try {
          retainedCtx?.shutdown();
        } catch {
          // best-effort — the child is going away anyway
        }
        return;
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
              "web-UI: recorded owner is stale (pid reuse suspected) — shutting down this web-UI child",
              "warning",
            );
            try {
              retainedCtx?.shutdown();
            } catch {
              // best-effort — the child is going away anyway
            }
            return;
          }
        }
      }
      const enabled = readWebUiSetting();
      if (!enabled) {
        await stopAll(true);
        return;
      }

      // Enabled: keep my membership fresh (TUI and web children alike).
      await registerMember(myMemberFields());

      if (webChild || mode !== "tui") return; // children: refresh only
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
    if (ctx.mode !== "tui" && !webChild) return; // json/print: no presence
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

  registerWebUiCommands(pi, { note, tick, stopAll, whitelist });
}
