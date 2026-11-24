/**
 * Pi-Extension: InvoiceNinja Time Tracking (AI attribution)
 * =====================================================================
 * Time-tracks the "AI" task of a mapped InvoiceNinja project for as long
 * as the agent is actually working (between `agent_start` and
 * `agent_settled`), for as long as a delegated run is working (/review-*,
 * /deep-plan, /deslop, /workflow — see the DELEGATED RUNS timer bullet
 * below), PAUSED while the agent blocks on a user-wait tool (ask_user,
 * plannotator_submit_plan, or any name in
 * little_coder.concurrency_user_wait_tools — the SAME list the
 * concurrency extension releases its slot for), and shows the running
 * total next to the `store` footer display (footer key "store-ai"):
 * `ai 1h 24m (€89.00)` (spinner frame in front of the label while
 * tracking).
 *
 * HOW THE MAPPING WORKS
 *   - cwd → longest configured path prefix (exact match works too) → project
 *     NAME. The name is matched case-insensitively against
 *     GET /api/v1/projects; the AI task is then found in that project
 *     (GET /api/v1/tasks?project_tasks=<id>) by description prefix
 *     ("AI"). If the project has no such task yet, it is created once
 *     (description = task_prefix) and a one-time notice is shown.
 *   - Initial resolution (unknown task id) uses the paginated list; once a
 *     task id is known, refreshes fetch a single GET /api/v1/tasks/{id}
 *     (the response embeds `client` and `project` sub-objects). A 404
 *     (task deleted server-side) evicts the resolution-cache entry and the
 *     full resolve path re-creates the task if needed.
 *
 * TIMER
 *   - agent_start → bulk-start the task (a dangling open entry — e.g. from
 *     a crashed session or manual use — is closed first, so the extension
 *     always owns exactly one running entry)
 *   - session_start → crash heal: a hard kill (SIGKILL / power loss) leaves
 *     the task's time entry open; no in-process hook can run at crash time,
 *     so the dangling entry is closed at launch. Entries closed after a
 *     gap > 30 min also report their close time plus an estimated actual
 *     end (mtime of the last pi session file for this cwd) and a hint to
 *     adjust the entry in the InvoiceNinja UI.
 *   - agent_settled / session_shutdown → bulk-stop (exactly one stop per
 *     run: a successful stop clears the remembered task id, so the
 *     fire-and-forget session_shutdown stop is a no-op)
 *   - DELEGATED RUNS: /review-*, /deep-plan, /deslop, and /workflow do
 *     their work in isolated pi subagent processes while the parent sits
 *     in its command handler — no agent run fires in the parent during
 *     the run. The pipeline machinery (mode-commands) and the workflow
 *     runner (workflow-runner) therefore emit start/end/wait events on
 *     the shared delegation-timing channel (see
 *     _shared/delegation-timing.ts) when a run starts, reaches its
 *     terminal state, or (a workflow gate prompt) blocks on human input.
 *     While at least one delegated run is working — or an agent run is
 *     working and not in a user-wait pause — the task timer stays on:
 *     the subagent wall time of a /review or /workflow run counts exactly
 *     like an agent run's. While EVERY active delegated run waits on the
 *     human (and no agent run is working) the timer pauses, like a
 *     user-wait; a user-wait pause during an agent run does NOT stop the
 *     timer while a delegated run is still working.
 *   - Subagent child processes (LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH)
 *     contribute nothing: they are full pi children sharing the parent's
 *     cwd, and the parent's open entry — driven by agent runs OR
 *     delegated runs — spans the child's wall time either way; a child
 *     crash-heal would otherwise close the parent's LIVE entry and
 *     fragment the time_log.
 *   - Disable-mid-run: if the config later resolves disabled/removed while
 *     we are tracking, the next agent_settled/session_shutdown does a
 *     best-effort stop using the remembered task target and
 *     env/user-scope credentials (fail-safe, never throws). If no
 *     credentials are available at all, the server-side timer keeps
 *     running until the next session_start crash heal closes it.
 *
 * DISPLAY (footer key "store-ai" → renders right after the `store`
 * display — pi sorts footer keys alphabetically, and "store-ai" > "store")
 *   - Leading label is "ai" by default; configurable via `display.label`
 *     (trimmed, max 12 chars).
 *   - While the task timer runs, a spinner glyph rotates in front of the
 *     label and the displayed time/cost TICKS LIVE: a local 500 ms tick
 *     re-renders the footer with the open run extrapolated from the local
 *     start clock (clamped to the period) — no API traffic. When the
 *     timer is stopped the footer is plain text (the server value).
 *   - Period total = the task's CLOSED time_log entries, clamped to the
 *     configured period (period semantics in display.ts), refreshed from
 *     the API every 30 s. The in-progress entry (end = 0) lands in
 *     time_log with its end time at stop; while we own the run the footer
 *     shows it live (base + local elapsed) and it snaps to the server
 *     value at stop / next refresh.
 *   - Cash = hours × rate (task.rate, else project.task_rate, else 0;
 *     symbol from the client's currency via GET /api/v1/statics,
 *     best-effort). The currency id comes from the client object embedded
 *     in the task snapshot (`include=client`), else the resolved client
 *     object, else a one-time GET /api/v1/clients/{id} (cached per client).
 *     Currency is best-effort: when no id is found the number is shown
 *     without a symbol.
 *   - Color: the status text carries its own ANSI color — `ready`
 *     renders GREEN (working) and `error` renders RED (the API is not
 *     working). `ctx.ui.setStatus` takes a plain string and both the
 *     built-in footer and the powerline footer render extension status
 *     text verbatim, so the extension must embed the color itself.
 *     Unconfigured states (no-key / no-base / no-project) keep the
 *     terminal default.
 *   - "billed" = the task's time was put on an invoice (task.invoice_id
 *     set; InvoiceNinja invoices a task's time in one go). With
 *     include_billed=false such a task contributes 0 and is labelled
 *     "(billed)".
 *
 * SECURITY
 *   - Project trust is fail-closed (shared isProjectTrustedFailClosed:
 *     trust.json decision first, then defaultProjectTrust "always";
 *     "ask"/"never"/unknown fail closed).
 *   - api_key / api_base never come from the per-repo scope (see the
 *     CONFIGURATION / CONFIG PRECEDENCE docs in config.ts).
 *   - API responses are bounded (~1 MiB) and every request is timed out
 *     (10 s).
 *
 * MODULES (this directory)
 *   - config.ts  — config types + parsing; the CONFIGURATION and CONFIG
 *                  PRECEDENCE docs live in its header
 *   - api.ts     — IN v5 API client; the "IN v5 API — verified" notes
 *                  live in its header
 *   - display.ts — pure time / format helpers for the footer
 *   - index.ts   — this file: the stateful extension entry (timers,
 *                  events, /invoiceninja command)
 *
 * Manual override: /invoiceninja status | add [project name] | on | off
 *                     | token <IN v5 API token> | base <url> | test (read-only API check)
 * Tests: vitest .pi/extensions/invoiceninja/index.test.ts
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import path from "node:path";
import { readUserWaitTools } from "../_shared/concurrency.mjs";
import { fileFreshnessKey } from "../_shared/freshness.mjs";
import {
  clearGlobalSettingsDocCache,
  getAgentDir,
  pkgSettingsRoot,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import {
  DELEGATION_TIMING_CHANNEL,
  parseDelegationTimingEvent,
} from "../_shared/delegation-timing.ts";
import {
  InApiError,
  backfillClientCurrencyId,
  clientCurrencyId,
  describeApiError,
  effectiveTaskRate,
  fetchTaskById,
  inFetch,
  inListAll,
  prefixMatch,
  shortErr,
  type ListResponse,
} from "./api.ts";
import {
  inNameEq,
  isPlainObject,
  matchProjectForCwd,
  matchProjectOrClient,
  parseInvoiceNinjaConfig,
  stripTrailingSlashes,
  type InClient,
  type InProject,
  type InTask,
  type InvoiceNinjaConfig,
  type ProjectMapEntry,
} from "./config.ts";
import {
  estimateLastActivityMs,
  fmtDuration,
  formatMoney,
  liveRunSeconds,
  openEntrySinceSec,
  parseTimeLog,
  periodStartSec,
  sumPeriodSeconds,
} from "./display.ts";

// Re-exports: index.test.ts imports the pure helpers (and the
// ProjectMapEntry type) from this entry point — keep them re-exported
// whenever a helper moves or changes name.
export {
  matchProjectForCwd,
  matchProjectOrClient,
  parseInvoiceNinjaConfig,
  type ProjectMapEntry,
};
export {
  estimateLastActivityMs,
  fmtDuration,
  formatMoney,
  liveRunSeconds,
  openEntrySinceSec,
  parseTimeLog,
  periodStartSec,
  sumPeriodSeconds,
};

// ─────────────────────────── constants ───────────────────────────

/** Footer status key — sorts just after the `store` display. */
const STATUS_KEY = "store-ai";
/** Spinner frames shown in the footer while the task timer runs. */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** Spinner tick interval (local animation — no API traffic). */
const SPINNER_MS = 500;
/**
 * ANSI colors for the footer status text. setStatus takes a plain string
 * and both the built-in footer and the powerline footer render extension
 * status text verbatim, so the extension supplies its own colors:
 * `ready` is green (working), `error` is red (API failing). Plain 16-color
 * codes — they degrade with the terminal's palette, and the color is
 * purely informational (the visible text carries the state too).
 */
const ANSI_GREEN = "\u001b[32m";
const ANSI_RED = "\u001b[31m";
const ANSI_RESET = "\u001b[0m";
/** How often the footer total is refreshed from the task's time_log. */
const REFRESH_MS = 30_000;
/** How long a resolved project/task target stays cached. */
const RESOLVE_TTL_MS = 10 * 60_000;

/**
 * Max interval between reconcile nudges (failed start/stop recovery).
 * A permanently broken API costs at most one attempt burst per minute.
 */
const SYNC_NUDGE_COOLDOWN_MS = 60_000;
/** How long the statics (currency) cache stays fresh. */
const STATIC_TTL_MS = 60 * 60_000;

interface ResolvedTarget {
  taskId: string;
  projectId?: string;
  /** task.rate, else project.task_rate, else 0. */
  taskRate: number;
  projectName?: string;
  clientName?: string;
  clientCurrencyId?: number;
  resolvedAt: number;
}

type DisplayState =
  | { kind: "off" }
  | { kind: "no-key" }
  | { kind: "no-base" }
  | { kind: "no-project" }
  | {
      kind: "ready";
      /** Period total of CLOSED entries (server value at last refresh). */
      seconds: number;
      /** Effective rate (task.rate else project.task_rate; 0 = unknown) —
       * kept so render time can extrapolate the live run's cost. */
      rate: number;
      /** Seconds of the open run folded into `seconds` at render time
       * (0 = nothing live). */
      live: number;
      cash: number | null;
      currency: string;
      tracking: boolean;
      billedHidden: boolean;
    }
  | { kind: "error"; message: string };

/** Synchronous directory check for the `add <path> …` explicit form. */
function isExistingDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Subagent child processes (isSubagentProcess, _shared/subagent-process.ts):
// the parent's open timer entry spans the child's wall time, so a child
// must neither crash-heal nor open/stop entries of its own: it contributes
// nothing.

// ─────────────────────── extension state ───────────────────────

export default function (pi: ExtensionAPI): void {
  // Timer state (this pi process == one session).
  let tracking: { taskId: string; startedAt: number } | null = null;
  let runActive = false;
  let runGen = 0;
  // USER-WAIT PAUSE state (see the tool_execution_start/end handlers):
  // `userWaitDepth` counts the CURRENT run's in-flight user-wait tool
  // calls; `userWaitCalls` maps toolCallId → the runGen that claimed it,
  // so a late tool_execution_end from a superseded run can never
  // decrement the new run's depth. Both reset on every run transition.
  let userWaitDepth = 0;
  const userWaitCalls = new Map<string, number>();
  // DELEGATED-RUN (pipeline / workflow) timer state — see the
  // delegation-timing channel docs in _shared/delegation-timing.ts:
  // runId → the run's state while it is live. `waiting` is true while the
  // run blocks on HUMAN input (a workflow gate prompt); a live run that
  // is not waiting is "working" and keeps the task timer on.
  const delegationRuns = new Map<
    string,
    { waiting: boolean; label?: string }
  >();
  /**
   * The session's ExtensionContext, captured from any pi.on handler (the
   * host delivers the same object every time). The delegation-timing
   * listener runs on the event bus, which does NOT pass a ctx, so the
   * timer transitions it triggers use the captured session ctx.
   */
  let sessionCtx: ExtensionContext | null = null;
  /** Task the most recent start attempt targeted (stop safety net). */
  let lastStartTaskId: string | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let lastStatusText: string | undefined = undefined;
  let displayState: DisplayState = { kind: "off" };
  /** Spinner animation state (footer only — no API traffic). */
  let spinFrame = 0;
  let spinTimer: ReturnType<typeof setInterval> | null = null;
  /** In-flight guard: a new refresh tick while one is running is
   * coalesced — a single follow-up refresh runs after it settles (trailing
   * edge), so state changes are never lost for up to an interval. */
  let refreshInFlight = false;
  let refreshQueued = false;
  /** Serialized timer operations (start/stop can never interleave). */
  let opChain: Promise<unknown> = Promise.resolve();
  /** Number of op callbacks currently executing (for the reconcile nudge). */
  let opDepth = 0;
  /** Timestamp of the last reconcile nudge (cooldown bookkeeping). */
  let lastSyncNudgeAt = 0;
  const resolutionCache = new Map<string, ResolvedTarget>();
  const currencyCache = { at: 0, map: new Map<number, string>() };
  const notifiedOnce = new Set<string>();
  /** Single-flight: concurrent resolves for the same key share one promise. */
  const resolving = new Map<string, Promise<ResolvedTarget | null>>();

  function timerOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = opChain.then(async () => {
      opDepth++;
      try {
        return await fn();
      } finally {
        opDepth--;
      }
    });
    opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ─────────────────────── config ───────────────────────

  /**
   * Per-key pick: the first scope (in order) whose `invoiceninja` block
   * HAS the key wins. undefined when no scope has it.
   */
  function pickKey(
    scopes: Array<Record<string, unknown> | null>,
    field: string,
  ): unknown {
    for (const scope of scopes) {
      const ns = scope ? scope["invoiceninja"] : undefined;
      if (isPlainObject(ns) && ns[field] !== undefined) return ns[field];
    }
    return undefined;
  }

  /**
   * Assemble the config from per-key resolution:
   *   - enabled / projects / task_prefix / display: first of the given
   *     scopes that has the key (caller decides whether the per-repo scope
   *     participates — it does only when the project is trusted);
   *   - api_key / api_base: env first, then the non-repo scopes only —
   *     the per-repo scope NEVER supplies credentials.
   */
  function buildConfig(
    project: Record<string, unknown> | null,
    global: Record<string, unknown> | null,
    pkg: Record<string, unknown> | null,
  ): InvoiceNinjaConfig {
    const cfg = parseInvoiceNinjaConfig({
      enabled: pickKey([project, global, pkg], "enabled"),
      projects: pickKey([project, global, pkg], "projects"),
      task_prefix: pickKey([project, global, pkg], "task_prefix"),
      display: pickKey([project, global, pkg], "display"),
    });
    // Credentials: env > user (agent dir) > pkg — never the repo scope.
    const credsScopes = [global, pkg];
    const envKey = (process.env.IN_AI_API_KEY ?? "").trim();
    if (envKey) {
      cfg.apiKey = envKey;
    } else {
      const v = pickKey(credsScopes, "api_key");
      if (typeof v === "string" && v.trim()) cfg.apiKey = v.trim();
    }
    const envBase = (process.env.IN_API_BASE ?? "").trim();
    if (envBase) {
      cfg.apiBase = stripTrailingSlashes(envBase);
    } else if (cfg.apiBase === null) {
      const v = pickKey(credsScopes, "api_base");
      if (typeof v === "string" && v.trim()) {
        cfg.apiBase = stripTrailingSlashes(v.trim());
      }
    }
    return cfg;
  }

  /**
   * Freshness-keyed memo for readConfig. The spinner tick calls
   * applyStatus → readConfig twice per second for as long as the footer
   * tracks, and readConfig → resolveLittleCoderSettings re-reads and
   * re-parses up to THREE settings files on every call (it is deliberately
   * unmemoized so edits apply mid-session). Keying on the mtime+size
   * freshness of exactly the files readConfig consumes (same key
   * convention as the shared trust memo) makes an unchanged file cost
   * lstats instead of read+parse, while an edit to any of them — or a
   * cwd change, or a PI_CODING_AGENT_DIR change — invalidates the memo on
   * the very next call: hot-reload semantics unchanged.
   */
  let configMemo: {
    key: string;
    value: {
      cfg: InvoiceNinjaConfig | null;
      whyOff: "no-key" | "no-base" | null;
    };
  } | null = null;

  function readConfigFreshnessKey(cwd: string): string {
    const agentDir = getAgentDir();
    return [
      cwd,
      fileFreshnessKey(path.join(cwd, ".pi", "settings.json")),
      fileFreshnessKey(path.join(agentDir, "settings.json")),
      fileFreshnessKey(path.join(agentDir, "trust.json")),
      fileFreshnessKey(path.join(pkgSettingsRoot(), ".pi", "settings.json")),
    ].join("|");
  }

  /**
   * Read the effective config (hot-reloaded from settings.json on every
   * call — memoized on file freshness, see readConfigFreshnessKey).
   * Returns cfg=null when the extension is inactive: "no-key" when
   * enabled but no API key is available, "no-base" when enabled but no API
   * base is configured, otherwise off/hidden.
   */
  function readConfig(ctx: ExtensionContext): {
    cfg: InvoiceNinjaConfig | null;
    whyOff: "no-key" | "no-base" | null;
  } {
    const key = readConfigFreshnessKey(ctx.cwd);
    if (configMemo && configMemo.key === key) return configMemo.value;
    let value: {
      cfg: InvoiceNinjaConfig | null;
      whyOff: "no-key" | "no-base" | null;
    };
    try {
      const resolved = resolveLittleCoderSettings(ctx.cwd);
      // Fail-closed project trust (shared matrix — same as
      // permission-gate): an untrusted repo's settings scope is ignored
      // entirely.
      const trusted = isProjectTrustedFailClosed(
        ctx.cwd,
        resolved.defaultProjectTrust,
      );
      const project = trusted ? resolved.project : null;
      const scopes = [project, resolved.global, resolved.pkg];
      const present = scopes.some(
        (s) => s !== null && isPlainObject(s) && "invoiceninja" in s,
      );
      if (!present) {
        value = { cfg: null, whyOff: null }; // normal off state — memoized
      } else {
        const cfg = buildConfig(project, resolved.global, resolved.pkg);
        if (!cfg.enabled) value = { cfg: null, whyOff: null };
        else if (!cfg.apiKey) value = { cfg: null, whyOff: "no-key" };
        else if (!cfg.apiBase) value = { cfg: null, whyOff: "no-base" };
        else value = { cfg, whyOff: null };
      }
    } catch {
      // Never memoize a fail-closed result: a transient read error must
      // not be latched across ticks — re-attempt (and re-fail closed)
      // on the next call.
      return { cfg: null, whyOff: null };
    }
    configMemo = { key, value };
    return value;
  }

  /**
   * Credentials-only config (env + user/pkg scope — never repo scope) for
   * the disable-mid-run best-effort stop. Null when no key or base is
   * available — then the server-side timer self-heals at the next
   * session_start heal.
   */
  function stopCredentialsCfg(
    ctx: ExtensionContext,
  ): InvoiceNinjaConfig | null {
    try {
      const resolved = resolveLittleCoderSettings(ctx.cwd);
      const cfg = buildConfig(null, resolved.global, resolved.pkg);
      return cfg.apiKey && cfg.apiBase ? cfg : null;
    } catch {
      return null;
    }
  }

  // ─────────────────────── resolution ───────────────────────

  function cachedTarget(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    projectName: string,
  ): ResolvedTarget | null {
    // The key includes the project NAME, so editing `projects` to point
    // this cwd at a different project cannot hit a stale target.
    const hit = resolutionCache.get(`${cfg.apiBase}\0${cwd}\0${projectName}`);
    if (hit && Date.now() - hit.resolvedAt < RESOLVE_TTL_MS) return hit;
    return null;
  }

  function storeTarget(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    projectName: string,
    target: ResolvedTarget,
  ): void {
    resolutionCache.set(`${cfg.apiBase}\0${cwd}\0${projectName}`, target);
  }

  function targetFromTask(
    task: InTask,
    project: InProject | null,
    fallbackClient?: InClient,
  ): ResolvedTarget {
    const rate =
      Number(task.rate) > 0
        ? Number(task.rate)
        : project && Number(project.task_rate) > 0
          ? Number(project.task_rate)
          : 0;
    return {
      taskId: task.id,
      projectId: project?.id,
      taskRate: rate,
      projectName: project?.name,
      clientName: task.client?.name,
      clientCurrencyId:
        clientCurrencyId(task.client) ?? clientCurrencyId(fallbackClient),
      resolvedAt: Date.now(),
    };
  }

  /**
   * Resolve what to track for cwd: `projects` map → project name → AI task
   * in that project (auto-created once when missing). The initial resolve
   * (unknown task id) is where the paginated list is still needed.
   */
  async function resolveTarget(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    ctx: ExtensionContext,
  ): Promise<ResolvedTarget | null> {
    const match = matchProjectForCwd(cfg.projects, cwd);
    if (!match) return null;
    const projects = (await inListAll(
      cfg,
      "/api/v1/projects",
    )) as unknown as InProject[];
    const live = projects.filter((p) => !p.is_deleted);
    let project: InProject | undefined;
    /** Client object seen during resolution (currency fallback source). */
    let matchedClient: InClient | undefined;
    if (match.client) {
      // Client-qualified pin: the name alone is ambiguous (or unknown),
      // so resolve strictly through the pinned client.
      const pin = match.client;
      const clients = (
        (await inListAll(cfg, "/api/v1/clients")) as unknown as InClient[]
      ).filter((c) => !c.is_deleted);
      matchedClient = clients.find((c) => inNameEq(c.name, pin));
      const r = matchProjectOrClient(live, clients, match.name, pin);
      project = r.kind === "project" ? r.project : undefined;
    } else {
      project = live.find((p) => inNameEq(p.name, match.name));
      if (!project) {
        // Not a project name — try it as a client (the "every project is
        // called General" layout, where the client is the identity).
        const clients = (
          (await inListAll(cfg, "/api/v1/clients")) as unknown as InClient[]
        ).filter((c) => !c.is_deleted);
        const r = matchProjectOrClient(live, clients, match.name);
        if (r.kind === "client-single") {
          project = r.project;
          matchedClient = r.client;
          notifyOnce(
            ctx,
            `clientmatch:${match.name}`,
            `invoiceninja: "${match.name}" is a client with one project — using "${r.project.name ?? "(unnamed)"}"; pin it explicitly with /invoiceninja add ${cwd} "${r.client.name ?? "?"}" "${r.project.name ?? "(unnamed)"}"`,
            "info",
          );
        } else if (r.kind === "client-multi") {
          notifyOnce(
            ctx,
            `clientmulti:${match.name}`,
            `invoiceninja: "${match.name}" is a client with ${r.projects.length} projects — pin one: /invoiceninja add ${cwd} "${r.client.name ?? "?"}" "<project>"`,
            "warning",
          );
          return null;
        }
      }
    }
    if (!project) {
      notifyOnce(
        ctx,
        `project:${match.name}`,
        match.client
          ? `invoiceninja: project "${match.name}" not found in client "${match.client}" — check the names (settings: little_coder.invoiceninja.projects)`
          : `invoiceninja: project "${match.name}" not found — check the name (settings: little_coder.invoiceninja.projects)`,
        "warning",
      );
      return null;
    }
    const tasks = (await inListAll(
      cfg,
      `/api/v1/tasks?project_tasks=${encodeURIComponent(project.id)}&include=client`,
    )) as unknown as InTask[];
    let task = tasks.find(
      (t) => !t.is_deleted && prefixMatch(t.description, cfg.taskPrefix),
    );
    if (!task) {
      const created = (await inFetch(cfg, "POST", "/api/v1/tasks/create", {
        client_id: project.client_id,
        project_id: project.id,
        description: cfg.taskPrefix,
      })) as { id?: string };
      if (!created?.id) {
        notifyOnce(
          ctx,
          `create:${project.id}`,
          "invoiceninja: could not create the AI task (see InvoiceNinja for details)",
          "error",
        );
        return null;
      }
      task = {
        id: created.id,
        description: cfg.taskPrefix,
        project_id: project.id,
        client_id: project.client_id,
      };
      notifyOnce(
        ctx,
        `created:${created.id}`,
        `invoiceninja: created task "${cfg.taskPrefix}" in project "${project.name}"`,
        "info",
      );
    }
    return targetFromTask(task, project, matchedClient);
  }

  async function safeResolve(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    ctx: ExtensionContext,
  ): Promise<ResolvedTarget | null> {
    const match = matchProjectForCwd(cfg.projects, cwd);
    if (!match) return null;
    const key = `${cfg.apiBase}\0${cwd}\0${match.name}`;
    const inflight = resolving.get(key);
    if (inflight) return inflight;
    const run = doSafeResolve(cfg, cwd, ctx, match.name).finally(() =>
      resolving.delete(key),
    );
    resolving.set(key, run);
    return run;
  }

  async function doSafeResolve(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    ctx: ExtensionContext,
    projectName: string,
  ): Promise<ResolvedTarget | null> {
    try {
      const target = await resolveTarget(cfg, cwd, ctx);
      if (target) storeTarget(cfg, cwd, projectName, target);
      return target;
    } catch (e) {
      if (e instanceof InApiError) {
        if (e.status === 404) {
          resolutionCache.delete(`${cfg.apiBase}\0${cwd}\0${projectName}`);
        }
        displayState = { kind: "error", message: `api ${e.status}` };
      } else {
        displayState = { kind: "error", message: shortErr(e) };
      }
      applyStatus(ctx);
      return null;
    }
  }

  /**
   * Fetch the task a resolved target points at via a single
   * GET /api/v1/tasks/{id} (no more paginated walk on the hot path).
   * A 404 (task deleted server-side) evicts the resolution-cache entry so
   * the caller falls back to the full resolve path (re-creates if needed).
   */
  async function getTaskSnapshot(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    projectName: string,
    target: ResolvedTarget,
  ): Promise<InTask | null> {
    try {
      return await fetchTaskById(cfg, target.taskId);
    } catch (e) {
      if (e instanceof InApiError && e.status === 404) {
        resolutionCache.delete(`${cfg.apiBase}\0${cwd}\0${projectName}`);
        return null;
      }
      throw e;
    }
  }

  // ─────────────────────── timer ops ───────────────────────

  async function bulkAction(
    cfg: InvoiceNinjaConfig,
    action: "start" | "stop",
    taskId: string,
  ): Promise<void> {
    await inFetch(cfg, "POST", "/api/v1/tasks/bulk", { action, ids: [taskId] });
  }

  /**
   * Transient = network-level failure (fetch error, timeout abort), a 5xx,
   * or a 429 rate-limit (the server explicitly says "try again", and the
   * 500 ms / 2 s backoff clears typical rate windows). Deterministic API
   * errors (401/403 auth, 404 gone, other 4xx) will not heal by retrying —
   * surface them immediately.
   */
  function isTransientApiFailure(e: unknown): boolean {
    return !(e instanceof InApiError) || e.status === 429 || e.status >= 500;
  }

  /**
   * Bounded retry for the AUTHORITATIVE server-side write (the bulk
   * start/stop). The ops are idempotent (start: same-task no-op; stop on
   * a closed entry: no-op), so re-sending after a timeout is safe. The
   * display side never gates this write: a stale-ctx death upstream must
   * not leave the server's time entry in the wrong state. A permanent
   * failure still throws — callers keep their existing error display /
   * remembered-id re-attempt paths (the next settle/shutdown re-issues
   * the stop; the next session_start heal closes any dangling entry).
   */
  async function bulkActionWithRetry(
    cfg: InvoiceNinjaConfig,
    action: "start" | "stop",
    taskId: string,
  ): Promise<void> {
    const delays = [500, 2_000];
    for (let attempt = 0; ; attempt++) {
      try {
        await bulkAction(cfg, action, taskId);
        return;
      } catch (e) {
        if (attempt >= delays.length || !isTransientApiFailure(e)) throw e;
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
  }

  function notifyOnce(
    ctx: ExtensionContext,
    key: string,
    message: string,
    type: "info" | "warning" | "error",
  ): void {
    if (notifiedOnce.has(key)) return;
    try {
      // NOTE: `ctx.hasUI` is a stale-ctx-checking getter (assertActive) —
      // it must be INSIDE the try: a session replacement (/clear, tree
      // switch, /resume) can invalidate the ctx between this call site
      // and here, and the throw must stay swallowed like any UI hiccup.
      if (!ctx.hasUI) return;
      notifiedOnce.add(key);
      ctx.ui.notify(message, type);
    } catch {
      // UI hiccup (or stale ctx) — never disturb the agent
    }
  }

  /**
   * Close a time entry that is still open on the task but not opened by us
   * (dangling — crash / hard kill / manual use in the InvoiceNinja UI) so
   * we always own at most one running entry. Returns true when something
   * was closed.
   */
  async function closeDanglingIfRunning(
    cfg: InvoiceNinjaConfig,
    cwd: string,
    projectName: string,
    target: ResolvedTarget,
    ctx: ExtensionContext,
  ): Promise<boolean> {
    const snap = await getTaskSnapshot(cfg, cwd, projectName, target);
    if (!snap) throw new InApiError(0, "task snapshot failed");
    if (!snap.is_running) return false;
    const openSince = openEntrySinceSec(snap.time_log);
    const closedAt = Date.now();
    try {
      await bulkAction(cfg, "stop", target.taskId);
    } catch {
      // proceed — the start below re-establishes a clean state
    }
    const gapMin =
      openSince === null
        ? null
        : Math.round((closedAt / 1000 - openSince) / 60);
    const sinceText =
      openSince === null
        ? ""
        : ` (open since ${new Date(openSince * 1000).toLocaleString()})`;
    const large = gapMin !== null && gapMin > 30;
    let fixText = "";
    if (large) {
      // The close happens at heal time, so a long gap means the entry's end
      // now over-counts: suggest the likely real end (last pi session in
      // this cwd) to make fixing it in the InvoiceNinja UI a one-line edit.
      let est: number | null = null;
      try {
        est = estimateLastActivityMs(ctx.cwd, closedAt);
      } catch {
        // Stale ctx — the hint is best-effort; the close itself already
        // succeeded and the notify below is stale-safe.
      }
      const estText =
        est !== null
          ? ` — estimated actual end ≈ ${new Date(est).toLocaleString()}`
          : "";
      fixText = ` — closed at ${new Date(closedAt).toLocaleString()}${estText}; adjust the entry's end time in InvoiceNinja`;
    }
    notifyOnce(
      ctx,
      `dangling:${target.taskId}:${openSince ?? "unknown"}`,
      `⚠️ invoiceninja: closed a dangling running entry on task ${target.taskId}${sinceText}${large ? fixText : ""}`,
      large ? "warning" : "info",
    );
    return true;
  }

  function startTimerOp(
    cfg: InvoiceNinjaConfig,
    target: ResolvedTarget,
    ctx: ExtensionContext,
  ): Promise<void> {
    lastStartTaskId = target.taskId;
    return timerOp(async () => {
      if (tracking?.taskId === target.taskId) return;
      // Close a dangling open entry (crash / manual use) so we always own
      // exactly one running entry.
      await closeDanglingIfRunning(
        cfg,
        ctx.cwd,
        target.projectName ?? "?",
        target,
        ctx,
      );
      await bulkActionWithRetry(cfg, "start", target.taskId);
      tracking = { taskId: target.taskId, startedAt: Date.now() };
      // The footer spinner reflects `tracking`, which is set here
      // (optimistic, pre-API) — the server's authoritative state is only
      // confirmed at the next snapshot refresh, and a start failure below
      // is handled by the error display + the next session_start heal.
      setSpinner(ctx, true);
    });
  }

  function stopTimerOp(
    cfg: InvoiceNinjaConfig,
    ctx: ExtensionContext,
  ): Promise<void> {
    return timerOp(async () => {
      const id = tracking?.taskId ?? lastStartTaskId;
      if (!id) return;
      const wasTracking = tracking?.taskId === id;
      const startedAt = tracking?.startedAt;
      tracking = null;
      try {
        setSpinner(ctx, false);
      } catch {
        // Stale ctx (session replacement landed while this op was queued
        // behind an in-flight network op): the footer is gone, but the
        // API stop below MUST still run — a dead session must not leave
        // the server's entry running.
      }
      try {
        await bulkActionWithRetry(cfg, "stop", id);
        // A SUCCESSFUL stop clears the remembered task id so the
        // fire-and-forget session_shutdown stop (or a later op) is a
        // no-op — exactly one bulk stop per run.
        lastStartTaskId = null;
      } catch (e) {
        // Retries exhausted (or a deterministic API error): keep
        // lastStartTaskId so the next stop (settle/shutdown) re-issues
        // it, and the next session_start heal closes any dangling entry.
        if (wasTracking) {
          notifyOnce(
            ctx,
            `stopfail:${id}:${startedAt}`,
            `invoiceninja: stop failed: ${shortErr(e)} — the AI task may still be running; will retry on the next stop`,
            "error",
          );
        }
      }
    });
  }

  // ─────────────────────── display ───────────────────────

  async function currencySymbol(
    cfg: InvoiceNinjaConfig,
    currencyId: number | undefined,
  ): Promise<string> {
    if (currencyId === undefined) return "";
    if (
      !currencyCache.map.has(currencyId) &&
      Date.now() - currencyCache.at > STATIC_TTL_MS
    ) {
      try {
        const data = (await inFetch(cfg, "GET", "/api/v1/statics")) as {
          currencies?: Array<{ id?: number; symbol?: string }>;
        };
        for (const c of data?.currencies ?? []) {
          if (typeof c?.id === "number" && typeof c?.symbol === "string") {
            currencyCache.map.set(c.id, c.symbol);
          }
        }
        currencyCache.at = Date.now();
      } catch {
        // best effort — the amount is shown without a symbol
      }
    }
    return currencyCache.map.get(currencyId) ?? "";
  }

  function statusText(state: DisplayState, label: string): string | undefined {
    switch (state.kind) {
      case "off":
        return undefined;
      case "no-key":
        return `${label}: no key`;
      case "no-base":
        return `${label}: no base`;
      case "no-project":
        return `${label}: no project`;
      case "error":
        return `${label}: ! ${state.message}`;
      case "ready": {
        const spin = state.tracking
          ? `${SPINNER_FRAMES[spinFrame % SPINNER_FRAMES.length]} `
          : "";
        const time = fmtDuration(state.seconds, state.live > 0);
        if (state.cash === null) {
          return `${spin}${label} ${time}${state.billedHidden ? " (billed)" : ""}`;
        }
        const money = formatMoney(state.cash, state.currency);
        return `${spin}${label} ${time} (${money})${state.billedHidden ? " (billed)" : ""}`;
      }
    }
  }

  /**
   * State to render: the last server refresh, plus — while this process
   * owns an open entry — a LIVE extrapolation of the current run: wall
   * clock since the local start stamp (clamped to the configured period)
   * folded into the closed total, with the cost recomputed at the
   * effective rate. Purely local (no API traffic): the server value is
   * authoritative and re-snaps at stop / next refresh. While a user-wait
   * pause owns the gap, `tracking` is null and the base is shown — the
   * human wait is neither extrapolated nor billed.
   */
  function effectiveState(cfg: InvoiceNinjaConfig | null): DisplayState {
    const state = displayState;
    if (
      state.kind !== "ready" ||
      !state.tracking ||
      !tracking ||
      state.billedHidden
    ) {
      return state;
    }
    const nowMs = Date.now();
    const live = liveRunSeconds(
      tracking.startedAt,
      nowMs,
      cfg ? periodStartSec(cfg.period, nowMs) : 0,
    );
    if (live === 0) return state;
    const seconds = state.seconds + live;
    return {
      ...state,
      seconds,
      live,
      cash: state.rate > 0 ? (seconds / 3600) * state.rate : state.cash,
    };
  }

  function applyStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const { cfg } = readConfig(ctx);
    const label = cfg?.label ?? "ai";
    const state = effectiveState(cfg);
    const text = statusText(state, label);
    if (text === lastStatusText) return;
    lastStatusText = text ?? "";
    // Green = working, red = the API is failing (see ANSI_GREEN/ANSI_RED
    // for why the color is embedded in the text); unconfigured states
    // (no-key / no-base / no-project) keep the terminal default.
    const colored =
      state.kind === "error"
        ? `${ANSI_RED}${text}${ANSI_RESET}`
        : state.kind === "ready"
          ? `${ANSI_GREEN}${text}${ANSI_RESET}`
          : text;
    try {
      ctx.ui.setStatus(STATUS_KEY, colored);
    } catch {
      // UI hiccup — never disturb the agent
    }
  }

  async function refreshDisplay(ctx: ExtensionContext): Promise<void> {
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    try {
      const { cfg, whyOff } = readConfig(ctx);
      if (!cfg) {
        displayState =
          whyOff === "no-key"
            ? { kind: "no-key" }
            : whyOff === "no-base"
              ? { kind: "no-base" }
              : { kind: "off" };
        applyStatus(ctx);
        return;
      }
      const match = matchProjectForCwd(cfg.projects, ctx.cwd);
      if (!match) {
        displayState = { kind: "no-project" };
        applyStatus(ctx);
        return;
      }
      try {
        let target = cachedTarget(cfg, ctx.cwd, match.name);
        if (!target) {
          // Cold start (nothing resolved yet this process).
          target = await safeResolve(cfg, ctx.cwd, ctx);
        }
        let snap = target
          ? await getTaskSnapshot(cfg, ctx.cwd, match.name, target)
          : null;
        if (target && !snap) {
          // Cached task 404'd server-side → the cache entry was evicted
          // above; fall back to the full resolve (re-creates if needed).
          target = await safeResolve(cfg, ctx.cwd, ctx);
          snap = target
            ? await getTaskSnapshot(cfg, ctx.cwd, match.name, target)
            : null;
        }
        if (!target || !snap) {
          if (displayState.kind !== "error") {
            displayState = { kind: "error", message: "no AI task" };
          }
          applyStatus(ctx);
          return;
        }
        const nowMs = Date.now();
        const nowSec = Math.floor(nowMs / 1000);
        let seconds = sumPeriodSeconds(
          parseTimeLog(snap.time_log),
          periodStartSec(cfg.period, nowMs),
          nowSec,
        );
        const billedHidden = !!snap.invoice_id && !cfg.includeBilled;
        const rate = billedHidden
          ? 0
          : effectiveTaskRate(snap, target.taskRate);
        let cash: number | null = null;
        let symbol = "";
        if (billedHidden) {
          seconds = 0; // the task's time was invoiced in one go
        } else if (seconds > 0 && rate > 0) {
          cash = (seconds / 3600) * rate;
        }
        if (rate > 0) {
          // Currency: the client embedded in the snapshot (include=client),
          // then the client recorded at resolve time, then a one-time
          // client-show backfill (cached per client). Resolved whenever a
          // rate exists — even before the first closed second — so the
          // live run extrapolation can carry the symbol from the start.
          let currencyId =
            clientCurrencyId(snap.client) ?? target.clientCurrencyId;
          if (currencyId === undefined && snap.client_id) {
            currencyId = await backfillClientCurrencyId(cfg, snap.client_id);
            if (currencyId !== undefined) {
              target.clientCurrencyId = currencyId;
            }
          }
          symbol = await currencySymbol(cfg, currencyId);
        }
        displayState = {
          kind: "ready",
          seconds,
          rate,
          live: 0,
          cash,
          currency: symbol,
          tracking: tracking?.taskId === target.taskId,
          billedHidden,
        };
      } catch (e) {
        displayState = { kind: "error", message: shortErr(e) };
      }
      applyStatus(ctx);
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        void refreshDisplay(ctx).catch(() => undefined);
      }
    }
  }

  function ensureRefreshTimer(ctx: ExtensionContext): void {
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      void refreshDisplay(ctx).catch(() => undefined);
      reconcileTimer(ctx);
    }, refreshPeriodMs());
    (refreshTimer as { unref?: () => void }).unref?.();
  }

  /**
   * RECONCILIATION: the op chain is the only writer to the server's timer
   * state, and a write can fail AFTER its caller has moved on (transient
   * API error, stale-ctx death mid-op). The event-driven re-sync (settle /
   * shutdown / user-wait resume) only fires on further activity — a long,
   * quiet run (one 10-minute tool call) has no more events, so a FAILED
   * START would otherwise never be retried within the run, and a FAILED
   * STOP would leave the entry running until the next session_start heal.
   * Re-sync whenever the DESIRED state (shouldTrack) and the OWNED state
   * (tracking) diverge. Bounded: never while an op is executing (opDepth —
   * no duplicate/in-flight interleaving, the ops are idempotent anyway),
   * and at most once per cooldown, so a permanently broken API costs at
   * most one attempt burst per minute and heals within a minute of
   * recovery. A stale ctx makes readConfig fail-safe to "off" — the nudge
   * then no-ops and the next session's timer owns the state.
   */
  function reconcileTimer(ctx: ExtensionContext): void {
    try {
      if (opDepth > 0) return;
      if (shouldTrack() === (tracking !== null)) return;
      const cooldown = nudgeCooldownMs();
      if (Date.now() - lastSyncNudgeAt < cooldown) return;
      lastSyncNudgeAt = Date.now();
      syncTimer(ctx);
    } catch {
      // Stale ctx / config death — nothing to reconcile on a dead session.
    }
  }

  /** Refresh period; env-overridable for tests (lazy read, ms). */
  function refreshPeriodMs(): number {
    const v = Number(process.env.IN_AI_REFRESH_MS);
    return Number.isFinite(v) && v > 0 ? v : REFRESH_MS;
  }

  /** Reconcile-nudge cooldown; env-overridable for tests (lazy read, ms). */
  function nudgeCooldownMs(): number {
    const v = Number(process.env.IN_AI_SYNC_NUDGE_MS);
    return Number.isFinite(v) && v > 0 ? v : SYNC_NUDGE_COOLDOWN_MS;
  }

  function stopRefreshTimer(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  /**
   * (Re)start or stop the footer spinner. Purely local: a 500 ms tick
   * advances the frame and re-renders the footer — which while tracking
   * also re-renders the live time/cost extrapolation (see
   * effectiveState) — no API traffic. The spinner only appears in the
   * "ready" state (see statusText), so an error footer never animates.
   */
  function setSpinner(ctx: ExtensionContext, on: boolean): void {
    if (on && !spinTimer) {
      spinFrame = 0;
      spinTimer = setInterval(() => {
        spinFrame += 1;
        try {
          applyStatus(ctx);
        } catch {
          // Stale ctx: the captured ctx goes stale after a session
          // replacement (/clear, tree switch, /resume). session_shutdown
          // clears this timer before the runner is invalidated, so this
          // catch is the backstop for any in-flight tick — a stale tick
          // must not take the process down (interval callbacks have no
          // other error sink).
        }
      }, SPINNER_MS);
      (spinTimer as { unref?: () => void }).unref?.();
    } else if (!on && spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
      applyStatus(ctx); // re-render the final frame-free text
    }
  }

  // ── DELEGATED-RUN (PIPELINE / WORKFLOW) TRACKING ─────────────────
  // /review-*, /deep-plan, /deslop, and /workflow do their work in
  // isolated pi subagent processes while the parent sits in its command
  // handler — no agent run (agent_start/agent_settled) fires in the
  // parent during the run. The pipeline machinery and the workflow runner
  // emit start/end/wait events on the shared delegation-timing channel
  // (see _shared/delegation-timing.ts) when a run starts, reaches its
  // terminal state, or (workflow gates) blocks on human input. The parent
  // tracks those runs the same way it tracks agent runs: the task timer
  // is on while an agent run is working (not in a user-wait pause) or at
  // least one delegated run is working, and it pauses while EVERY active
  // delegated run waits on the human — subagent wall time of a /review or
  // /workflow run counts just like an agent run's, and a gate prompt is
  // billed like an ask_user wait.
  /** True while at least one delegated run is live and NOT blocked on human input. */
  function anyDelegationWorking(): boolean {
    for (const run of delegationRuns.values()) if (!run.waiting) return true;
    return false;
  }

  /**
   * Desired timer state. Every timer transition funnels through this —
   * the start/stop ops are idempotent (start: same-task no-op; stop:
   * no-id no-op) and serialized on opChain, so a redundant call is a
   * no-op and start/stop can never interleave.
   */
  function shouldTrack(): boolean {
    return (runActive && userWaitDepth === 0) || anyDelegationWorking();
  }

  /** Move the timer toward shouldTrack() (start if work, stop if none). */
  function syncTimer(ctx: ExtensionContext): void {
    if (shouldTrack()) {
      startRunTimer(ctx, runGen);
      return;
    }
    const { cfg } = readConfig(ctx);
    if (cfg) void stopTimerOp(cfg, ctx).catch(() => undefined);
    else stopIfTrackingMidDisable(ctx);
  }

  // ─────────────────────── events ───────────────────────

  /**
   * Best-effort stop of an in-flight timer when the config later resolves
   * disabled/removed: uses the remembered task target plus env/user-scope
   * credentials. Fail-safe — never throws; when no credentials are left,
   * the server-side timer self-heals at the next session_start heal.
   */
  function stopIfTrackingMidDisable(ctx: ExtensionContext): void {
    if (!tracking && !lastStartTaskId) return;
    const stopCfg = stopCredentialsCfg(ctx);
    if (stopCfg) {
      void stopTimerOp(stopCfg, ctx).catch(() => undefined);
    }
  }

  /**
   * (Re)start this run's task timer: resolve the target and start it.
   * Fire-and-forget with a generation guard — used by agent_start AND by
   * the user-wait resume (the user answered a blocking question, the
   * agent is working again).
   */
  function startRunTimer(ctx: ExtensionContext, myGen: number): void {
    // Fire-and-forget; the .catch is LOAD-BEARING: this IIFE awaits
    // safeResolve (a network round-trip) and re-reads ctx getters
    // (ctx.cwd / applyStatus / notifyOnce) after the gap. A session
    // replacement (/clear, tree switch, /resume, /fork) invalidates the
    // captured ctx mid-flight, the getters throw "stale after session
    // replacement", and without the catch the rejection is UNHANDLED —
    // pi registers no unhandledRejection handler, so Node escalates it
    // to uncaughtException and the whole process exits. The work is
    // best-effort billing; dropping it for a dead session is correct.
    void (async () => {
      const { cfg } = readConfig(ctx);
      if (!cfg) return;
      const match = matchProjectForCwd(cfg.projects, ctx.cwd);
      if (!match) return;
      const target =
        cachedTarget(cfg, ctx.cwd, match.name) ??
        (await safeResolve(cfg, ctx.cwd, ctx));
      // myGen/shouldTrack re-check: the caller's state may have changed
      // while resolution was in flight (agent_settled queued its stop
      // first in the serialized opChain; a user-wait tool started — the
      // human is waiting now, so do NOT open the entry for the agent-run
      // case; or the delegating pipeline/workflow run ENDED — its end
      // event arrived while the resolve was in flight, and opening the
      // entry now would bill a finished run). The one remaining race — a
      // settle/end in the micro-window AFTER this guard passes — can
      // leave a seconds-long spurious entry; acceptable for
      // fire-and-forget resolution.
      if (!target || myGen !== runGen || !shouldTrack()) return;
      try {
        await startTimerOp(cfg, target, ctx);
        void refreshDisplay(ctx).catch(() => undefined);
      } catch (e) {
        displayState = { kind: "error", message: shortErr(e) };
        applyStatus(ctx);
        notifyOnce(
          ctx,
          `startfail:${target.taskId}:${Date.now()}`,
          `invoiceninja: start failed: ${shortErr(e)}`,
          "error",
        );
      }
    })().catch(() => undefined);
  }

  /**
   * Pause the run's timer while the agent blocks on HUMAN feedback
   * (user-wait tool): best-effort SILENT stop of the entry WE started —
   * a no-op when not tracking (never started, or already stopped).
   * The matching resume goes through startRunTimer when the LAST
   * user-wait call of the run ends.
   */
  function stopRunTimerForUserWait(ctx: ExtensionContext, myGen: number): void {
    // .catch is load-bearing — same stale-ctx rationale as startRunTimer.
    void (async () => {
      if (myGen !== runGen || !runActive) return;
      const stopCfg = readConfig(ctx).cfg ?? stopCredentialsCfg(ctx);
      if (!stopCfg) return;
      await stopTimerOp(stopCfg, ctx).catch(() => undefined);
      void refreshDisplay(ctx).catch(() => undefined);
    })().catch(() => undefined);
  }

  pi.on("session_start", (_event, ctx) => {
    stopRefreshTimer();
    lastStatusText = undefined;
    ensureRefreshTimer(ctx);
    void refreshDisplay(ctx).catch(() => undefined);
    // Subagent child: the parent owns the timer (see agent_start) — no
    // crash heal here, it would close the parent's LIVE entry.
    if (isSubagentProcess()) return;
    sessionCtx = ctx;
    // Crash heal: a hard kill (SIGKILL / power loss) leaves the task's
    // time entry open — no in-process hook can run at crash time, so close
    // the dangling entry at launch instead (it is re-checked before every
    // start as well).
    // .catch is load-bearing — same stale-ctx rationale as startRunTimer
    // (a fast /resume or double /clear can invalidate this ctx while the
    // heal's resolve is in flight).
    void (async () => {
      const { cfg } = readConfig(ctx);
      if (!cfg) return;
      const match = matchProjectForCwd(cfg.projects, ctx.cwd);
      if (!match) return;
      const target =
        cachedTarget(cfg, ctx.cwd, match.name) ??
        (await safeResolve(cfg, ctx.cwd, ctx));
      if (!target) return;
      await closeDanglingIfRunning(cfg, ctx.cwd, match.name, target, ctx).catch(
        () => undefined,
      );
    })().catch(() => undefined);
  });

  // Agent actually starts working → own the task timer for the run.
  pi.on("agent_start", (_event, ctx) => {
    if (isSubagentProcess()) return; // subagent: the parent owns the timer
    sessionCtx = ctx;
    runActive = true;
    runGen += 1;
    userWaitDepth = 0;
    userWaitCalls.clear();
    startRunTimer(ctx, runGen);
  });

  // Agent fully done (no auto-continuation) → release the task timer.
  pi.on("agent_settled", (_event, ctx) => {
    if (isSubagentProcess()) return; // subagent: the parent owns the timer
    sessionCtx = ctx;
    runActive = false;
    // Any user-wait pause state belongs to this run — drop it BEFORE the
    // async transition so a late tool_execution_end (dispatched after
    // settle) can never resume a settled run.
    userWaitDepth = 0;
    userWaitCalls.clear();
    // A delegated run may still be working (its subagents keep running
    // after the agent turn settles) — syncTimer keeps the timer on in
    // that case and stops it only when nothing is working anymore.
    syncTimer(ctx);
    void refreshDisplay(ctx).catch(() => undefined);
  });

  // ── USER-WAIT PAUSE ─────────────────────────────────────────────────
  // While the agent blocks on a user-wait tool (ask_user,
  // plannotator_submit_plan, or any name in
  // little_coder.concurrency_user_wait_tools — the SAME list the
  // concurrency extension releases its slot for), the session does no
  // work → the timer pauses so waiting for human feedback is not
  // billed. The depth claim is SYNCHRONOUS (before any await) so
  // parallel user-wait calls in one turn can never double-stop; the
  // resume fires only when the LAST of them ends AND the run is still
  // active — a settle that lands in the meantime wins.
  pi.on("tool_execution_start", (event, ctx) => {
    if (isSubagentProcess()) return; // subagent: the parent owns the timer
    sessionCtx = ctx;
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    // The GLOBAL user-wait list is the single source of truth; re-read on
    // every call (freshness-cached, never throws).
    if (!readUserWaitTools().includes(toolName)) return;
    if (!runActive) return; // no run in flight — nothing to pause
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    if (id) userWaitCalls.set(id, runGen);
    const wasWaiting = userWaitDepth > 0;
    userWaitDepth += 1;
    if (!wasWaiting) {
      // Pause only when the session does no other work: a delegated run
      // (pipeline/workflow) that is still working keeps the timer on
      // while the agent run waits on the human — a stop here would also
      // kill the subagents' time.
      if (!shouldTrack()) stopRunTimerForUserWait(ctx, runGen);
    }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    if (isSubagentProcess()) return; // subagent: the parent owns the timer
    sessionCtx = ctx;
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (!readUserWaitTools().includes(toolName)) return;
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    let paired = true;
    if (id) {
      // A late end from a SUPERSEDED run (or a start we never counted)
      // must not touch this run's depth.
      paired = userWaitCalls.get(id) === runGen;
      userWaitCalls.delete(id);
    }
    if (!paired || userWaitDepth <= 0) return;
    userWaitDepth -= 1;
    if (userWaitDepth > 0) return; // more user-wait calls still in flight
    // The LAST user-wait call ended → the agent is working again.
    // runActive re-check: a settle while waiting already stopped the
    // timer and reset this state — never resume a settled run.
    if (runActive) startRunTimer(ctx, runGen);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    stopRefreshTimer();
    setSpinner(ctx, false);
    if (isSubagentProcess()) return; // subagent: the parent owns the timer
    runActive = false;
    userWaitDepth = 0;
    userWaitCalls.clear();
    // The delegated-run set is per-session: clear it on shutdown (a run can
    // never outlive its session) so nothing session-scoped can linger after
    // the timer is released below.
    delegationRuns.clear();
    // Drop the captured session ctx: this runner is about to be invalidated
    // (dispose → invalidate lands right after session_shutdown), and the
    // delegation-timing listener must see a NULL ctx rather than a stale
    // one between this shutdown and the next session_start.
    sessionCtx = null;
    // .catch is load-bearing — same stale-ctx rationale as startRunTimer.
    void (async () => {
      const { cfg } = readConfig(ctx);
      if (cfg) {
        await stopTimerOp(cfg, ctx).catch(() => undefined);
      } else {
        stopIfTrackingMidDisable(ctx);
      }
    })().catch(() => undefined);
  });

  // Delegated-run (pipeline/workflow) timer signals — the parent owns the
  // timer for those runs too (the subagent children skip tracking). The
  // bus is in-process and synchronous, so the state updates below are
  // strictly ordered with the emitter's run lifecycle. The listener uses
  // the captured session ctx (the event bus delivers no ctx).
  pi.events.on(DELEGATION_TIMING_CHANNEL, (data: unknown) => {
    if (isSubagentProcess()) return; // the parent owns the timer
    const ctx = sessionCtx;
    if (!ctx) return; // session_start not seen yet — nothing to track on
    const event = parseDelegationTimingEvent(data);
    if (!event) return; // malformed payload — fail safe, never desync
    let changed = false;
    if (event.kind === "start") {
      if (!delegationRuns.has(event.runId)) {
        delegationRuns.set(event.runId, {
          waiting: false,
          ...(event.label !== undefined ? { label: event.label } : {}),
        });
        changed = true;
      }
    } else if (event.kind === "end") {
      if (delegationRuns.delete(event.runId)) changed = true;
    } else {
      const run = delegationRuns.get(event.runId);
      if (run && run.waiting !== event.on) {
        run.waiting = event.on;
        changed = true;
      }
    }
    if (!changed) return;
    syncTimer(ctx);
  });

  // ─────────────────────── command ───────────────────────

  pi.registerCommand("invoiceninja", {
    description:
      "InvoiceNinja time tracking: status | add [project name] | on | off | token <IN v5 API token> | base <url> | test",
    handler: async (args, ctx) => {
      // pi always passes a string ("" for a bare /invoiceninja) — an empty
      // argument means "status".
      const trimmed = args.trim();
      const first = trimmed.split(/\s+/)[0] || "status";
      const sub = first.toLowerCase();
      const rest = trimmed.slice(first.length).trim();
      const { cfg } = readConfig(ctx);
      const cwd = ctx.cwd;

      if (sub === "status") {
        const lines = ["invoiceninja:"];
        if (!cfg) {
          lines.push(
            "  inactive — no little_coder.invoiceninja config (or enabled: false)",
          );
        } else {
          const match = matchProjectForCwd(cfg.projects, cwd);
          lines.push(`  api         ${cfg.apiBase}`);
          lines.push(`  key         ${cfg.apiKey ? "set" : "MISSING"}`);
          lines.push(
            `  display     period=${cfg.period} include_billed=${cfg.includeBilled}`,
          );
          lines.push(
            `  mapping     ${
              match
                ? `${match.key} → "${match.name}"${match.client ? ` (client "${match.client}")` : ""}`
                : "none for this cwd"
            }`,
          );
          if (match) {
            const target = cachedTarget(cfg, cwd, match.name);
            if (target) {
              lines.push(
                `  resolved    task ${target.taskId}${target.projectName ? ` (project "${target.projectName}")` : ""} rate=${target.taskRate || "?"}`,
              );
            }
          }
          lines.push(
            `  timer       ${tracking ? `RUNNING (task ${tracking.taskId})` : "stopped"}`,
          );
          if (delegationRuns.size > 0) {
            const waiting = [...delegationRuns.values()].filter(
              (r) => r.waiting,
            ).length;
            lines.push(
              `  delegated   ${delegationRuns.size} active (${waiting} waiting for user)`,
            );
          }
          lines.push(
            `  footer      ${statusText(effectiveState(cfg), cfg?.label ?? "ai") ?? "(hidden)"}`,
          );
        }
        try {
          ctx.ui.notify(lines.join("\n"), "info");
        } catch {
          // non-UI mode
        }
        return;
      }

      if (sub === "token") {
        // Works even while inactive — this is the FIRST setup step, so it
        // must not require an enabled config. Writes api_key to the USER
        // (agent-dir) scope only: the per-repo scope never supplies
        // credentials, and this write goes to the user file, not the repo.
        const value = rest.trim();
        if (!value) {
          ctx.ui.notify(
            "invoiceninja: usage: /invoiceninja token <IN v5 API token>",
            "warning",
          );
          return;
        }
        try {
          const result = await updateGlobalSettings((doc) => {
            const lc = isPlainObject(doc["little_coder"])
              ? doc["little_coder"]
              : {};
            const ns = isPlainObject(lc["invoiceninja"])
              ? lc["invoiceninja"]
              : {};
            doc["little_coder"] = {
              ...lc,
              invoiceninja: { ...ns, api_key: value },
            };
          });
          if (!result.ok) {
            ctx.ui.notify(
              `invoiceninja: settings write failed (${result.path}): ${result.error ?? "unknown error"}`,
              "error",
            );
            return;
          }
          clearGlobalSettingsDocCache();
          // Never echo the token back whole — last 4 chars only.
          const masked = value.length > 8 ? `…${value.slice(-4)}` : "(set)";
          const { cfg: nowCfg } = readConfig(ctx);
          const tail = nowCfg
            ? " — active"
            : " — also set `enabled: true` (and a projects mapping) to activate";
          ctx.ui.notify(
            `invoiceninja: API key ${masked} set in ${result.path}${tail}`,
            "info",
          );
        } catch (e) {
          ctx.ui.notify(`invoiceninja: token failed: ${shortErr(e)}`, "error");
        }
        return;
      }

      if (sub === "base") {
        // Works even while inactive — a first setup step. Writes api_base
        // to the USER (agent-dir) scope only (never the repo scope).
        const value = rest.trim();
        let url: URL;
        try {
          url = new URL(value);
        } catch {
          ctx.ui.notify(
            `invoiceninja: not a valid URL: ${value} — usage: /invoiceninja base <url>`,
            "warning",
          );
          return;
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          ctx.ui.notify(
            `invoiceninja: api base must be http(s): ${value}`,
            "warning",
          );
          return;
        }
        // Keep any subpath the instance may be served under; only trim
        // whitespace and trailing slashes (mirrors the config parser).
        const normalized = stripTrailingSlashes(value);
        try {
          const result = await updateGlobalSettings((doc) => {
            const lc = isPlainObject(doc["little_coder"])
              ? doc["little_coder"]
              : {};
            const ns = isPlainObject(lc["invoiceninja"])
              ? lc["invoiceninja"]
              : {};
            doc["little_coder"] = {
              ...lc,
              invoiceninja: { ...ns, api_base: normalized },
            };
          });
          if (!result.ok) {
            ctx.ui.notify(
              `invoiceninja: settings write failed (${result.path}): ${result.error ?? "unknown error"}`,
              "error",
            );
            return;
          }
          clearGlobalSettingsDocCache();
          const { cfg: nowCfg } = readConfig(ctx);
          const tail = nowCfg
            ? " — active"
            : " — also set `enabled: true`, an API key (/invoiceninja token), and a projects mapping to activate";
          ctx.ui.notify(
            `invoiceninja: API base ${normalized} set in ${result.path}${tail}`,
            "info",
          );
        } catch (e) {
          ctx.ui.notify(`invoiceninja: base failed: ${shortErr(e)}`, "error");
        }
        return;
      }

      if (sub === "test") {
        // Read-only connection/auth/wiring check against the live API —
        // never creates a task, never starts/stops anything. Credentials
        // come from env/user/pkg scope (never repo), and are tested even
        // while `enabled: false` — this is the "did I configure this
        // right?" command.
        const lines: string[] = ["invoiceninja: API check"];
        let creds: InvoiceNinjaConfig | null = null;
        try {
          const resolved = resolveLittleCoderSettings(ctx.cwd);
          creds = buildConfig(null, resolved.global, resolved.pkg);
        } catch {
          creds = null;
        }
        if (!creds) {
          lines.push(
            "  ✗ no config  no little_coder.invoiceninja block in user scope — run: /invoiceninja base <url> and /invoiceninja token <token>",
          );
          ctx.ui.notify(lines.join("\n"), "warning");
          return;
        }
        if (!creds.apiBase) {
          lines.push(
            "  ✗ no API base — run: /invoiceninja base <url> (or set $IN_API_BASE)",
          );
          ctx.ui.notify(lines.join("\n"), "warning");
          return;
        }
        if (!creds.apiKey) {
          lines.push(
            "  ✗ no API key — run: /invoiceninja token <IN v5 API token>",
          );
          ctx.ui.notify(lines.join("\n"), "warning");
          return;
        }
        lines.push(`  base      ${creds.apiBase}`);
        try {
          const list = (await inFetch(
            creds,
            "GET",
            "/api/v1/projects?per_page=1",
          )) as ListResponse;
          const total = list?.meta?.pagination?.total_pages;
          lines.push(
            `  ✓ auth      projects endpoint reachable${
              typeof total === "number" ? ` (page 1 of ${total})` : ""
            }`,
          );
        } catch (e) {
          lines.push(`  ✗ auth      ${describeApiError(e)}`);
          ctx.ui.notify(lines.join("\n"), "error");
          return;
        }
        try {
          const statics = (await inFetch(creds, "GET", "/api/v1/statics")) as {
            currencies?: unknown[];
          } | null;
          const n = Array.isArray(statics?.currencies)
            ? statics.currencies.length
            : 0;
          lines.push(`  ✓ statics   OK${n ? ` (${n} currencies)` : ""}`);
        } catch (e) {
          lines.push(`  ✗ statics   ${describeApiError(e)}`);
          ctx.ui.notify(lines.join("\n"), "error");
          return;
        }
        const { cfg } = readConfig(ctx);
        if (!cfg) {
          // Key + base verified above; the extension itself is off.
          lines.push(
            "  · extension is disabled — set `enabled: true` in little_coder.invoiceninja",
          );
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        const match = matchProjectForCwd(cfg.projects, ctx.cwd);
        if (!match) {
          // A missing mapping is a config gap, not an API failure: report it,
          // but still run the API checks below so the report stays complete.
          lines.push(
            "  ✗ mapping   none for this cwd — run: /invoiceninja add [project name]",
          );
        } else {
          lines.push(
            `  ✓ mapping   ${path.resolve(ctx.cwd)} → "${match.name}"${match.client ? ` (client "${match.client}")` : ""}`,
          );
        }
        // Each list fetch gets its own labeled failure line, so a failed
        // check names the endpoint that failed (auth + statics are checked
        // above; projects + clients here, tasks after resolution).
        const failList = (label: string, e: unknown) => {
          lines.push(`  ✗ ${label}  ${describeApiError(e)}`);
          ctx.ui.notify(lines.join("\n"), "error");
        };
        let projects: InProject[];
        try {
          projects = (await inListAll(
            cfg,
            "/api/v1/projects",
          )) as unknown as InProject[];
        } catch (e) {
          failList("projects", e);
          return;
        }
        const live = projects.filter((p) => !p.is_deleted);
        lines.push(`  ✓ projects  ${live.length} live`);
        let clients: InClient[];
        try {
          clients = (
            (await inListAll(cfg, "/api/v1/clients")) as unknown as InClient[]
          ).filter((c) => !c.is_deleted);
        } catch (e) {
          failList("clients", e);
          return;
        }
        lines.push(`  ✓ clients   ${clients.length} live`);
        if (!match) {
          // Nothing to resolve — the API checks above are the full report.
          lines.push(
            "  → API is healthy — add a mapping to enable tracking for this cwd",
          );
          ctx.ui.notify(lines.join("\n"), "warning");
          return;
        }
        const r = matchProjectOrClient(live, clients, match.name, match.client);
        const project =
          r.kind === "project" || r.kind === "client-single"
            ? r.project
            : undefined;
        if (!project) {
          lines.push(
            r.kind === "client-multi"
              ? `  ✗ resolve   "${match.name}" is a client with ${r.projects.length} projects — pin one: /invoiceninja add ${path.resolve(ctx.cwd)} "${r.client.name ?? "?"}" "<project>"`
              : `  ✗ resolve   "${match.name}" not found on the server${match.client ? ` (client "${match.client}")` : ""}`,
          );
          ctx.ui.notify(lines.join("\n"), "error");
          return;
        }
        if (r.kind === "client-single") {
          lines.push(
            `  ✓ resolve   "${project.name ?? "(unnamed)"}" (id ${project.id}) — via client "${r.client.name ?? "?"}"`,
          );
        }
        let tasks: InTask[];
        try {
          tasks = (await inListAll(
            cfg,
            `/api/v1/tasks?project_tasks=${encodeURIComponent(project.id)}`,
          )) as unknown as InTask[];
        } catch (e) {
          failList("tasks", e);
          return;
        }
        const task = tasks.find(
          (t) => !t.is_deleted && prefixMatch(t.description, cfg.taskPrefix),
        );
        lines.push(
          task
            ? `  ✓ task      "${task.description}" (${task.id})`
            : `  · task      no "${cfg.taskPrefix}" task yet — created automatically on first run`,
        );
        lines.push(
          "  → all good — tracking starts automatically on the next agent run",
        );
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (sub === "on" || sub === "off") {
        // The lifecycle switch: writes `enabled` to the USER (agent-dir)
        // scope (never the repo). The timer then follows the existing
        // event lifecycle from the next settings read (agent_start /
        // agent_settled / user-wait pauses); `off` additionally stops the
        // in-flight timer right away (best-effort) so billing never
        // outlives the decision.
        const enable = sub === "on";
        try {
          const result = await updateGlobalSettings((doc) => {
            const lc = isPlainObject(doc["little_coder"])
              ? doc["little_coder"]
              : {};
            const ns = isPlainObject(lc["invoiceninja"])
              ? lc["invoiceninja"]
              : {};
            doc["little_coder"] = {
              ...lc,
              invoiceninja: { ...ns, enabled: enable },
            };
          });
          if (!result.ok) {
            ctx.ui.notify(
              `invoiceninja: settings write failed (${result.path}): ${result.error ?? "unknown error"}`,
              "error",
            );
            return;
          }
          clearGlobalSettingsDocCache();
          if (!enable) {
            // The timer must not outlive the decision: best-effort stop
            // of the in-flight entry (remembered target + credentials).
            stopIfTrackingMidDisable(ctx);
          }
          const { cfg } = readConfig(ctx);
          ctx.ui.notify(
            enable
              ? cfg
                ? "invoiceninja: ON — the timer starts on the next agent start"
                : "invoiceninja: enabled: true written — but the effective config is still inactive (API key / base / mapping, or a repo-scope override); check /invoiceninja status"
              : cfg
                ? "invoiceninja: OFF (user scope) — but a repo-scope enabled: true keeps it active; the timer will restart on the next agent start"
                : "invoiceninja: OFF — in-flight timer stopped (best-effort); no further tracking until /invoiceninja on",
            "info",
          );
        } catch (e) {
          ctx.ui.notify(`invoiceninja: ${sub} failed: ${shortErr(e)}`, "error");
        }
        return;
      }

      if (!cfg) {
        ctx.ui.notify(
          "invoiceninja: inactive — configure little_coder.invoiceninja in settings.json (see extension header)",
          "warning",
        );
        return;
      }
      if (sub === "add") {
        // Map a cwd to a project, validated against the API first so the
        // user gets explicit found / not-found feedback. Two forms:
        //   add [project name]              name this cwd (default: its
        //                                   directory's base name)
        //   add <path> <client> <project>   explicit client-qualified pin
        //                                   (when a client has several —
        //                                   or unnamed — projects). Client
        //                                   and project may each contain
        //                                   spaces: the longest existing
        //                                   client name wins the boundary.
        // The name form falls back to matching the name as a CLIENT when
        // no project has it (the "every project is General" layout).
        const restTrim = rest.trim();
        const tokens = restTrim ? restTrim.split(/\s+/) : [];
        const dirKey = path.resolve(
          tokens.length >= 3 && isExistingDir(tokens[0]) ? tokens[0] : cwd,
        );
        // Explicit form: "<path> <client> <project>" — client and project
        // may each contain spaces; the word boundary is resolved below
        // against the live client list (longest existing client wins).
        const explicitTokens =
          tokens.length >= 3 && isExistingDir(tokens[0])
            ? tokens.slice(1)
            : null;
        const projectName = explicitTokens
          ? ""
          : restTrim || path.basename(cwd);
        try {
          const projects = (await inListAll(
            cfg,
            "/api/v1/projects",
          )) as unknown as InProject[];
          const live = projects.filter((p) => !p.is_deleted);
          // Clients are only fetched for an explicit pin, or when the
          // name matches no project (client fallback).
          const needClients =
            explicitTokens !== null ||
            !live.some((p) => inNameEq(p.name, projectName));
          let clients: InClient[] = [];
          if (needClients) {
            clients = (
              (await inListAll(cfg, "/api/v1/clients")) as unknown as InClient[]
            ).filter((c) => !c.is_deleted);
          }
          let project: InProject | undefined;
          let pinClient: InClient | undefined;
          if (explicitTokens) {
            // "<client> <project>" with an unknown word boundary — the
            // longest existing client name wins, the rest is the project.
            const words = explicitTokens;
            const availC =
              clients.map((c) => String(c.name ?? "?")).join(", ") ||
              "(no clients)";
            let errMissingProject: string | null = null;
            for (let k = words.length - 1; k >= 1; k--) {
              const candClient = words.slice(0, k).join(" ");
              const candProject = words.slice(k).join(" ");
              const client = clients.find((c) => inNameEq(c.name, candClient));
              if (!client) continue;
              const under = live.filter((x) => x.client_id === client.id);
              const p = under.find((x) => inNameEq(x.name, candProject));
              if (p) {
                project = p;
                pinClient = client;
                break;
              }
              if (!errMissingProject) {
                const underNames = under
                  .map((x) => `"${x.name ?? "(unnamed)"}"`)
                  .join(", ");
                errMissingProject = `project "${candProject}" not found in client "${client.name ?? "?"}" (projects there: ${underNames || "none"})`;
              }
            }
            if (!project) {
              ctx.ui.notify(
                `invoiceninja: ${
                  errMissingProject ??
                  `no client named in "${words.join(" ")}" (available: ${availC}) — form: add <path> <client> <project>`
                }`,
                "error",
              );
              return;
            }
          } else {
            const r = matchProjectOrClient(live, clients, projectName);
            if (r.kind === "project") project = r.project;
            else if (r.kind === "client-single") {
              project = r.project;
              pinClient = r.client;
            } else if (r.kind === "client-multi") {
              ctx.ui.notify(
                `invoiceninja: "${projectName}" is a client with ${r.projects.length} projects (${r.projects.map((p) => `"${p.name ?? "(unnamed)"}"`).join(", ")}) — pin one: /invoiceninja add ${dirKey} "${r.client.name ?? "?"}" "<project>"`,
                "error",
              );
              return;
            } else {
              const avail =
                live.map((p) => String(p.name ?? "?")).join(", ") ||
                "(no projects)";
              ctx.ui.notify(
                `invoiceninja: project "${projectName}" not found (available: ${avail})`,
                "error",
              );
              return;
            }
          }
          if (!project) return;
          // The stored value is a client-qualified pin when the name
          // matched through a client (or a pin was given explicitly) —
          // plain names are only used when the project name is unique.
          const resolvedClient = pinClient;
          const entry: ProjectMapEntry = resolvedClient
            ? {
                client: resolvedClient.name ?? "",
                project: project.name ?? projectName,
              }
            : (project.name ?? projectName);
          const result = await updateGlobalSettings((doc) => {
            const lc = isPlainObject(doc["little_coder"])
              ? doc["little_coder"]
              : {};
            const ns = isPlainObject(lc["invoiceninja"])
              ? lc["invoiceninja"]
              : {};
            const projectsMap = isPlainObject(ns["projects"])
              ? ns["projects"]
              : {};
            projectsMap[dirKey] = entry;
            doc["little_coder"] = {
              ...lc,
              invoiceninja: { ...ns, projects: projectsMap },
            };
          });
          if (!result.ok) {
            ctx.ui.notify(
              `invoiceninja: settings write failed (${result.path}): ${result.error ?? "unknown error"}`,
              "error",
            );
            return;
          }
          clearGlobalSettingsDocCache();
          const tasks = (await inListAll(
            cfg,
            `/api/v1/tasks?project_tasks=${encodeURIComponent(project.id)}`,
          )) as unknown as InTask[];
          const hasTask = tasks.some(
            (t) => !t.is_deleted && prefixMatch(t.description, cfg.taskPrefix),
          );
          const target = resolvedClient
            ? `client "${resolvedClient.name ?? "?"}" / project "${project.name ?? projectName}" (id ${project.id})`
            : `project "${project.name ?? projectName}" (id ${project.id})`;
          ctx.ui.notify(
            `invoiceninja: mapped ${dirKey} → ${target} in ${result.path}${hasTask ? "" : ` — no "${cfg.taskPrefix}"-prefixed task yet; it will be created on first run`}`,
            "info",
          );
        } catch (e) {
          ctx.ui.notify(`invoiceninja: add failed: ${shortErr(e)}`, "error");
        }
        return;
      }
      ctx.ui.notify(
        `invoiceninja: unknown subcommand "${sub}" (status | add | on | off | token | test)`,
        "warning",
      );
    },
  });
}
