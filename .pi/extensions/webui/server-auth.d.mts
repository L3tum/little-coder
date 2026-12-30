// Declarations for server-auth.mjs. server.mjs re-exports this focused
// contract so existing Web-UI imports remain unchanged.

/** Mask path-like tokens, collapse whitespace, and cap the resulting length. */
export function sanitizeErrorMessage(msg: string, maxLen?: number): string;

/** Failed-auth allowance per peer before lockout. */
export const AUTH_FAIL_LIMIT: number;
/** Fixed failure-window duration in milliseconds. */
export const AUTH_FAIL_WINDOW_MS: number;

/** One per-peer fixed-window failed-auth throttle. */
export interface AuthThrottle {
  isThrottled(peer: string): boolean;
  recordFailure(peer: string): void;
  clear(peer: string): void;
  reset(): void;
}

export interface AuthThrottleOpts {
  limit?: number;
  windowMs?: number;
  maxPeers?: number;
  now?: () => number;
}

export function createAuthThrottle(opts?: AuthThrottleOpts): AuthThrottle;

/** Shared globalThis-backed throttle registry (test hook). */
export function __getWebUiAuthThrottleRegistry(): Set<AuthThrottle>;

/** Reset every registered throttle (test hook). */
export function resetWebUiAuthThrottles(): void;
