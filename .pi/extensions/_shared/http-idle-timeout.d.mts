// Type declarations for http-idle-timeout.mjs (the HTTP idle-timeout resolver
// + in-place dispatcher patch). Sibling `.d.mts` next to the `.mjs`: under the
// repo's `moduleResolution: "bundler"`, a `./http-idle-timeout.mjs` import from
// TS resolves to this declaration (TS maps `.mjs` → `.d.mts`). Keep it in sync
// with the module's exports — a wrong declaration here is a declaration bug,
// not something a `.d.ts` fallback can fix.
//
// The module is plain dependency-light ESM (undici + sibling _shared modules)
// so jiti-loaded TS extensions and any plain-.mjs consumer can import it. See
// the module header for why the patch mutates pi's installed dispatcher
// instead of replacing it (pi's per-client `error` listener, proxy handling,
// pooling and connection factories must survive).

/** `little_coder` settings key (ms; "disabled"/"off"/"none" mean 0). */
export const SETTINGS_KEY: "http_idle_timeout_ms";
/** Env override, inherited by spawned children. */
export const TIMEOUT_ENV: "LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS";
/** Truthy (1/true/yes/on) opts the whole mechanism out. */
export const DISABLE_ENV: "LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT";
/** Applied to subagent children when nothing else is configured (15 min). */
export const DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS: number;

/** Why a decision has the value it has. */
export type HttpIdleTimeoutSource =
  "env" | "setting" | "pi" | "default-child" | "off" | "pi-default";

/**
 * The inputs of a decision (`unknown` because they arrive from settings files
 * and env and are validated by {@link parseHttpIdleTimeoutMs}). `piValue` is
 * the user's pi `httpIdleTimeoutMs` — absent means pi was never told.
 */
export interface HttpIdleTimeoutInputs {
  envValue?: unknown;
  settingValue?: unknown;
  piValue?: unknown;
  subagent?: boolean;
}

export interface HttpIdleTimeoutDecision {
  /** ms to enforce; `null` = leave whatever pi installed alone. */
  ms: number | null;
  source: HttpIdleTimeoutSource;
}

/** True in a little-coder subagent child (`LITTLE_CODER_SUBAGENT=1`). */
export function isSubagentProcess(): boolean;

/**
 * Coerce a configured value: non-negative integer (or numeric string) → ms;
 * `"disabled"`/`"off"`/`"none"` → 0; absent/empty/malformed → null.
 */
export function parseHttpIdleTimeoutMs(value: unknown): number | null;

/** Pure precedence resolution over explicit inputs (also used by tests). */
export function resolveHttpIdleTimeoutMs(
  input?: HttpIdleTimeoutInputs,
): HttpIdleTimeoutDecision;

/** Read every configured input for this process (settings scopes + env). */
export function readHttpIdleTimeoutConfig(cwd?: string): {
  envValue: unknown;
  settingValue: unknown;
  piValue: unknown;
  subagent: boolean;
};

/**
 * The dispatcher pi installed, or undefined. Reads both undici global-slot
 * spellings (`.2` and the legacy `.1`), so it also works against a
 * differently versioned bundled copy of undici.
 */
export function getGlobalDispatcher(): unknown;

export interface ApplyHttpIdleTimeoutResult {
  /** True when the dispatcher is (or already was) at `ms`. */
  ok: boolean;
  /** Graph paths that were written, for logging/diagnostics. */
  patched: string[];
  /** Fields that already held exactly `ms` (a no-op re-apply is still `ok`). */
  already?: number;
  /** Why nothing was patched: invalid ms, no dispatcher, or fields not found. */
  reason?: string;
}

/**
 * Rewrite the idle timeouts inside an installed dispatcher graph, at every
 * depth: option bags (governing clients created from now on) and live clients'
 * own `headers timeout` / `body timeout` fields (governing connections that are
 * already open). Bounded walk; never throws — on an unexpected shape it reports
 * `ok: false` and pi's own timeout stays in force. `ms === 0` disables.
 */
export function applyHttpIdleTimeoutMs(
  ms: number,
  root?: unknown,
): ApplyHttpIdleTimeoutResult;

export interface InstallHttpIdleTimeoutResult extends HttpIdleTimeoutDecision {
  applied: boolean;
  /** The dispatcher the patch was (or would have been) applied to. */
  dispatcher?: unknown;
  ok?: boolean;
  patched?: string[];
  already?: number;
  reason?: string;
}

/**
 * Read → resolve → apply, for a process that is starting up. Never throws and
 * never notifies; the caller decides how loud to be.
 */
export function installHttpIdleTimeout(opts?: {
  cwd?: string;
  now?: () => number;
}): InstallHttpIdleTimeoutResult;
