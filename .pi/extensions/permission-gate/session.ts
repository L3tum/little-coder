// Per-session security state and dangerous-call bookkeeping. These helpers
// are stateless with respect to the extension factory; the file-backed stores
// remain the single source of truth shared with the security extension.

import {
  recordDangerousCall,
  trackDangerousCallWrite,
} from "../_shared/dangerous-calls.mjs";
import { parseSecurityPolicy } from "../_shared/security-policy.mjs";
import {
  readSecuritySessionOverrides,
  writeSecuritySessionOverrides,
} from "../_shared/security-session.mjs";
import {
  SANDBOX_ENV,
  SANDBOX_SCOPES,
  resolveSandboxPoliciesDetailedCached,
  type SandboxPolicyResolution,
  type SandboxScope,
} from "./policy.ts";

export { drainDangerousCallWrites } from "../_shared/dangerous-calls.mjs";

export function sessionIdOf(ctx: unknown): string | null {
  try {
    const sm = (
      ctx as {
        sessionManager?: { getSessionId?: () => unknown } | null;
      } | null
    )?.sessionManager;
    const id = sm?.getSessionId?.();
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

/**
 * Flag a dangerous-scope bash invocation on the shared per-session store.
 * The write remains fire-and-forget; its promise is retained only so test
 * cleanup can deterministically drain it.
 */
export function markDangerousCall(
  sessionId: string | null,
  command: string,
  decision: "approved" | "auto-allowed" | "denied",
): void {
  try {
    const write = recordDangerousCall({ sessionId, command, decision });
    trackDangerousCallWrite(write);
  } catch {
    /* fail-safe: flagging must never throw on the command path */
  }
}

export function effectiveSandbox(
  cwd: string,
  sessionId: string | null,
): SandboxPolicyResolution {
  const base = resolveSandboxPoliciesDetailedCached(cwd);
  // Session overrides are a FRESH store read per call (unmemoized).
  const o = sessionId ? readSecuritySessionOverrides(sessionId) : null;
  if (!o) return base;
  const policies = { ...base.policies };
  const sources = { ...base.sources };
  for (const scope of SANDBOX_SCOPES) {
    const v = parseSecurityPolicy(o[scope]);
    if (v) {
      policies[scope] = v;
      sources[scope] = "session";
    }
  }
  return { policies, sources };
}

/** One-line effective-policy status shared by /sandbox views. */
export function sandboxStatusLine(
  cwd: string,
  sessionId: string | null,
): string {
  const res = effectiveSandbox(cwd, sessionId);
  const sourceLabel = (scope: SandboxScope): string => {
    switch (res.sources[scope]) {
      case "session":
        return "session";
      case "env":
        return `env ${SANDBOX_ENV[scope]}`;
      case "project":
        return "project .pi/settings.json";
      case "global":
        return "global settings";
      case "pkg":
        return "pkg .pi/settings.json";
      default:
        return "default";
    }
  };
  return (
    `python=${res.policies.python} [${sourceLabel("python")}], ` +
    `typescript=${res.policies.typescript} [${sourceLabel("typescript")}], ` +
    `dangerous=${res.policies.dangerous} [${sourceLabel("dangerous")}]`
  );
}

/** Persist a dangerous_tool "For this Session" exact approval. */
export function saveExactSessionApproval(
  sessionId: string | null,
  rawCommand: string,
): { saved: boolean; exact: boolean } {
  // The gate trims command input before scanning, while the shared resolver
  // accepts hand-built sources with leading whitespace. Store one canonical
  // exact key at the save boundary as well as at load/lookup.
  const command = typeof rawCommand === "string" ? rawCommand.trimStart() : "";
  if (command.length === 0) return { saved: false, exact: false };

  const existing =
    sessionId !== null ? readSecuritySessionOverrides(sessionId) : null;
  const existingPrefixes = existing?.prefixes;
  const prefixRecord =
    typeof existingPrefixes === "object" &&
    existingPrefixes !== null &&
    !Array.isArray(existingPrefixes)
      ? existingPrefixes
      : null;
  const hasBlanketPrefix = typeof existingPrefixes === "string";
  const matchingPrefixKeys = prefixRecord
    ? Object.keys(prefixRecord).filter((key) => key.trimStart() === command)
    : [];
  const existingExactPrefixes = existing?.exactPrefixes;
  const matchingExactKeys =
    existingExactPrefixes && typeof existingExactPrefixes === "object"
      ? Object.keys(existingExactPrefixes).filter(
          (key) => key.trimStart() === command,
        )
      : [];

  // If legacy data contains several whitespace aliases, retain the strictest
  // ordinary policy rather than accidentally dropping a deny/ask sibling.
  const policyRank = { allow: 0, ask: 1, deny: 2 } as const;
  let existingPolicy: "allow" | "ask" | "deny" | null = null;
  if (prefixRecord)
    for (const key of matchingPrefixKeys) {
      const policy = prefixRecord[key];
      if (
        (policy === "allow" || policy === "ask" || policy === "deny") &&
        (existingPolicy === null ||
          policyRank[policy] > policyRank[existingPolicy])
      )
        existingPolicy = policy;
    }

  // An ordinary allow entry already covers the exact command and must retain
  // its word-boundary behavior. Every other approval gets an exact marker;
  // ask/deny entries and blanket policies remain intact for siblings.
  const ordinaryAllowAlreadyCoversCommand =
    existingPolicy === "allow" && matchingExactKeys.length === 0;
  const needsExactMarker = !ordinaryAllowAlreadyCoversCommand;
  const exactUpdate: Record<string, boolean> = {};
  for (const key of matchingExactKeys)
    if (key !== command) exactUpdate[key] = false;
  if (needsExactMarker) exactUpdate[command] = true;

  const prefixesUpdate: Record<string, "allow" | "ask" | "deny" | null> = {};
  if (!hasBlanketPrefix) {
    // Canonicalize the ordinary key too, but preserve its original policy.
    // A blanket is the one shape that must not be replaced by an entry object.
    for (const key of matchingPrefixKeys)
      if (key !== command) prefixesUpdate[key] = null;
    prefixesUpdate[command] = existingPolicy ?? "allow";
  }

  const saved =
    sessionId !== null &&
    writeSecuritySessionOverrides(sessionId, {
      ...(!hasBlanketPrefix ? { prefixes: prefixesUpdate } : {}),
      ...(Object.keys(exactUpdate).length > 0
        ? { exactPrefixes: exactUpdate }
        : {}),
    });
  return { saved, exact: needsExactMarker };
}
