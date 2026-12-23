// Type declarations for little-coder-settings.mjs (the shared `little_coder`
// settings resolver/writer). Sibling `.d.mts` next to the `.mjs`: under the
// repo's `moduleResolution: "bundler"`, a `./little-coder-settings.mjs` import
// from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`). Same
// caveat as settings-write.d.mts: no `.d.ts` fallback for a `.mjs` source —
// if this declaration is wrong the fix is a declaration fix.
//
// The module itself is plain dependency-light ESM so the plain-.mjs launcher
// (bin/) can import it natively and the jiti-loaded TS extensions can import
// it with these types.

/**
 * The `little_coder` namespace in a pi settings file. Values are `unknown`
 * (user-provided data) — consumers cast to their own structural types.
 * Declared keys are documented here; the open index signature keeps
 * forward-compat for keys added later.
 */
export interface LittleCoderNamespace {
  /** Fallback model profile (see benchmark-profiles). */
  default_model_profile?: unknown;
  /** Per-model profiles keyed by `provider/model` prefix. */
  model_profiles?: unknown;
  /**
   * Extra bash SAFE_PREFIXES entries (see permission-gate). Polymorphic:
   *  - `string[]`  → global prefixes (applied to every repo).
   *  - `Record<string, string[]>` → per-repo map: each key is an absolute
   *    repo path whose value is that repo's extra prefixes; the reserved
   *    key `"global"` holds global prefixes. Written by the `/allow` and
   *    `/deny` commands (see permission-gate).
   */
  bash_allow?: unknown;
  /** false disables token-limit auto-continue (see token-limit-guard). */
  token_limit_auto_continue?: unknown;
  /**
   * Safety-valve toggle for step-loop detection (loop-guard extension): when
   * off, the "think → tool call" rhythm is never detected — no steer
   * nudge, no in-run abort — in both main sessions and subagent children.
   * Only a strict boolean `false` disables it (default ON, fail-open on
   * settings-read errors).
   */
  loop_detection?: unknown;
  /**
   * Global machine-wide cap on concurrent pi instances (default 8 — see
   * getMaxConcurrency). Read from the GLOBAL file only.
   */
  max_concurrency?: unknown;
  /**
   * Bounded queue wait in ms before a queued request degrades to running
   * uncounted (default 10 min, clamped to 1 hour — see getQueueMaxWaitMs).
   * Read from the GLOBAL file only.
   */
  concurrency_queue_max_wait_ms?: unknown;
  /**
   * Array of tool names that block on human feedback; while blocked the
   * concurrency extension releases the session's slot (default
   * ["ask_user", "plannotator_submit_plan", "dangerous_tool"] — see
   * getUserWaitTools). Read from the GLOBAL file only.
   */
  concurrency_user_wait_tools?: unknown;
  /**
   * Cap on concurrent ACTIVE (queued + running) subagent runs within ONE
   * process — in-process backpressure in front of the slot pool (default
   * 64, 0 = unlimited — see getMaxQueuedSubagents). Read from the GLOBAL
   * file only.
   */
  max_queued_subagents?: unknown;
  /**
   * InvoiceNinja AI time tracking (see extensions/invoiceninja). Opt-in:
   * inactive unless `enabled: true` is explicitly set. Shape:
   * { enabled?: boolean, api_base?: string, api_key?: string,
   *   projects?: Record<cwdPathPrefix, projectName>, task_prefix?: string,
   *   display?: { period?: "today"|"week"|"month"|"overall",
   *               include_billed?: boolean } }.
   */
  invoiceninja?: unknown;
  [key: string]: unknown;
}

export interface SettingsResolution {
  /** Per-key merge result: project → global → pkg-shipped. */
  merged: LittleCoderNamespace;
  /** Raw <cwd>/.pi/settings.json `little_coder` block (or null). */
  project: LittleCoderNamespace | null;
  /** Raw <agentDir>/settings.json `little_coder` block (or null). */
  global: LittleCoderNamespace | null;
  /** Raw shipped .pi/settings.json `little_coder` block (or null). */
  pkg: LittleCoderNamespace | null;
  /**
   * Top-level `defaultProjectTrust` from the GLOBAL settings file
   * ("ask" | "always" | "never", per pi's DefaultProjectTrust; unknown strings
   * pass through as-is and fail closed at the consumer), or null when
   * unset/invalid. Consumed by permission-gate's project-scope bash_allow
   * trust matrix.
   */
  defaultProjectTrust: string | null;
}

/** Read of one settings file (namespace block + defaultProjectTrust). */
export interface ScopeRead {
  namespace: LittleCoderNamespace | null;
  defaultProjectTrust: string | null;
}

/**
 * pi's agent dir: $PI_CODING_AGENT_DIR (with `~` / `~/x` expansion, same
 * convention as bin/little-coder.mjs step 8) or ~/.pi/agent.
 */
export function getAgentDir(): string;

/**
 * The little-coder package root (shipped .pi/settings.json lives here).
 * _shared/ is <pkgRoot>/.pi/extensions/_shared, so three levels up.
 * LITTLE_CODER_PKG_ROOT overrides for tests.
 */
export function pkgSettingsRoot(): string;

/**
 * Read one settings file. Returns null when the file is missing, malformed,
 * or has no usable `little_coder` object — never throws.
 * Freshness-cached (lstat mtime-ns + size key checked every call; see the
 * .mjs for the full invalidation story). Cache-hit results are shared by
 * reference — treat them as read-only.
 */
export function readLittleCoderScope(path: string): ScopeRead | null;

/**
 * Test helper: drop the scope freshness cache so the next read re-reads
 * disk (mirrors `clearGlobalSettingsDocCache`).
 */
export function clearLittleCoderScopeCache(): void;

/**
 * Per-key merge: for each top-level key of `little_coder`, the first scope
 * (project → global → pkg) that HAS the key wins. No deep merge.
 */
export function mergeNamespaces(
  project: LittleCoderNamespace | null,
  global: LittleCoderNamespace | null,
  pkg: LittleCoderNamespace | null,
): LittleCoderNamespace;

/**
 * Resolve the `little_coder` namespace with project → global → pkg precedence.
 * `cwd` defaults to process.cwd(). Per-file freshness-cached (a file
 * unchanged since the last read is served without open/read/parse; any
 * rewrite re-reads on the next call), so settings edits apply mid-session on the next turn/operation.
 */
export function resolveLittleCoderSettings(cwd?: string): SettingsResolution;

/**
 * Resolve a single `little_coder` key with trust-gated precedence. `trusted`
 * true → project → global → pkg (exactly `resolved.merged[key]`); `trusted`
 * false → global → pkg (the project scope is ignored, so an untrusted repo
 * can never supply its own value for a security-relevant key). Returns
 * `undefined` when no in-scope scope has the key.
 */
export function resolveKey(
  resolved: Pick<SettingsResolution, "project" | "global" | "pkg">,
  key: string,
  trusted: boolean,
): unknown;

// ── GLOBAL settings document: the single freshness-cached reader ──────────
// The typed getters below read ONLY the global file
// ($PI_CODING_AGENT_DIR/settings.json or ~/.pi/agent/settings.json) — no
// project/pkg scope, no trust gate (see the .mjs header's CANONICAL GLOBAL
// PRECEDENCE note). They are the single implementation of the values the
// former local readers (concurrency.mjs, skill-inject, subagent/settings.ts)
// each re-derived; every getter is fail-safe (default on missing/malformed
// file or invalid value) and never throws.

/** Default cap when `little_coder.max_concurrency` is missing/invalid/non-positive. */
export const DEFAULT_MAX_CONCURRENCY: number;
/** Bounded queue wait default (ms) — 10 minutes; must stay finite. */
export const DEFAULT_QUEUE_MAX_WAIT_MS: number;
/** Hard cap on the bounded queue wait (ms) — 1 hour. */
export const MAX_QUEUE_WAIT_MS: number;
/** Default cap on ACTIVE (queued + running) subagent runs per process — 64. */
export const DEFAULT_MAX_QUEUED_SUBAGENTS: number;
/** Default user-wait tool names (["ask_user", "plannotator_submit_plan", "dangerous_tool"]). */
export const DEFAULT_USER_WAIT_TOOLS: string[];

/**
 * Read + parse the global settings.json document, freshness-cached
 * (path-keyed `${mtimeMs}:${size}` key; only successful reads cached; a
 * missing/malformed file returns null and is never cached). The parsed
 * document is returned verbatim (any JSON root type) — shape checks live in
 * the callers. Treat the returned object as read-only (cached by reference).
 */
export function readGlobalSettingsDoc(): Record<string, unknown> | null;

/** Test helper: drop the global-settings freshness cache. */
export function clearGlobalSettingsDocCache(): void;

/**
 * `little_coder.max_concurrency` (global machine-wide cap): finite number ≥
 * 1 floored to an integer; invalid/non-positive → DEFAULT_MAX_CONCURRENCY (8).
 */
export function getMaxConcurrency(): number;

/**
 * `little_coder.concurrency_queue_max_wait_ms` (ms): finite number ≥ 1
 * floored and clamped to MAX_QUEUE_WAIT_MS; missing/invalid →
 * DEFAULT_QUEUE_MAX_WAIT_MS (10 min).
 */
export function getQueueMaxWaitMs(): number;

/**
 * `little_coder.max_queued_subagents`: cap on concurrent ACTIVE (queued or
 * running) subagent runs within one process — the subagent runner refuses
 * past it with a retryable error instead of queueing work that cannot run.
 * Finite number ≥ 0 floored (0 = unlimited); missing/invalid →
 * DEFAULT_MAX_QUEUED_SUBAGENTS (64).
 */
export function getMaxQueuedSubagents(): number;

/**
 * `little_coder.concurrency_user_wait_tools`: an array of trimmed, non-empty
 * tool-name strings (an explicit empty/all-invalid array → [], feature
 * disabled); non-array/missing → DEFAULT_USER_WAIT_TOOLS.
 */
export function getUserWaitTools(): string[];

export interface SettingsUpdateResult {
  ok: boolean;
  /** Absolute path of the settings file that was (or would be) written. */
  path: string;
  error?: string;
}

/**
 * Read-modify-write the GLOBAL (per-user) settings file —
 * `$PI_CODING_AGENT_DIR/settings.json` or `~/.pi/agent/settings.json`.
 *
 * `mutate` receives the parsed top-level JSON document (a plain object) and
 * may modify it in place. Every other top-level key (and every other
 * `little_coder` key) is preserved. The write is atomic (temp file +
 * rename), creates the agent dir if missing, and the entire
 * read-modify-write runs under the shared proper-lockfile lock (see
 * settings-write.mjs for the protocol).
 *
 * Fail-safe: if the file exists but is malformed JSON (or not a plain
 * object) the write is REFUSED and an error is returned — a corrupt settings
 * file is never clobbered.
 *
 * Async; never throws: every failure is returned as `{ ok: false, error }`.
 */
export function updateGlobalSettings(
  mutate: (doc: Record<string, unknown>) => void,
): Promise<SettingsUpdateResult>;

/**
 * Read pi's own (non-`little_coder`) top-level settings keys
 * `shellPath` / `shellCommandPrefix` — the same two values pi's settings
 * manager feeds to the built-in bash tool. Precedence: project
 * (`<cwd>/.pi/settings.json`) beats global (`<agentDir>/settings.json`).
 * Never throws; missing/malformed files contribute nothing.
 */
export function readShellSettings(cwd?: string): {
  shellPath?: string;
  shellCommandPrefix?: string;
};
