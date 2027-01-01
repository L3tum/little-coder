// Public permission-gate facade. Keep this file as the compatibility boundary
// for pi's extension loader and existing importers; implementations live in
// focused modules beside it.

export { default } from "./factory.ts";

export {
  BASH_ALLOW_GLOBAL_KEY,
  _getBashAllowCacheKeysForTests,
  _getBashAllowLegacyFallbackForTests,
  _getLoadedBashAllowPrefixesForTests,
  _getLoadedBashAllowRepoPrefixCountForTests,
  _getLoadedSafePrefixesForTests,
  _resetBashAllowMigrationStateForTests,
  _whenBashAllowMigrationSettledForTests,
  allowBashPrefix,
  buildBashAllow,
  clearBashAllowCache,
  denyBashPrefix,
  describeStillAllowed,
  ensureBashAllowLoaded,
  getSafePrefixes,
  migrateBashAllowToSecurityPrefixes,
  normalizeAllowPrefix,
  parseBashAllow,
  parseExtraPrefixes,
  sanitizeBashAllowEntries,
  splitGlobalFlag,
} from "./allowlist.ts";
export type { BashAllowOpResult, BashAllowParsed } from "./allowlist.ts";

export {
  NON_TS_DIAGNOSTIC_PATTERNS,
  TYPESCRIPT_DIAGNOSTIC_PATTERNS,
  hasShellControlOperator,
  isNonTsDiagnosticCommand,
  isTypescriptDiagnosticCommand,
} from "./command-patterns.ts";

export {
  expandCdPath,
  getExternalWorkspaceAccess,
  hasParentTraversal,
  isGuardedSecretPath,
  isNoopCd,
  isWithinWorkspace,
  resolveCdTarget,
  resolveWorkspacePath,
} from "./workspace.ts";
export type { ExternalFilePolicy } from "./workspace.ts";

export {
  CLASSIC_GATE_POLICIES,
  DANGEROUS_PROMPT_TITLE,
  DEFAULT_SANDBOX_POLICIES,
  PYTHON_SAFE_PREFIXES,
  SANDBOX_SCOPES,
  TYPESCRIPT_SAFE_PREFIXES,
  bashBlockReason,
  evaluateBashGated,
  isSafeBash,
  parseSandboxPolicy,
  resetSandboxPolicyMemo,
  resolveSandboxPolicies,
  resolveSandboxPoliciesDetailed,
  resolveSandboxPoliciesDetailedCached,
  safePrefixBoundaryNote,
} from "./policy.ts";
export type {
  BashGateDecision,
  SandboxPolicies,
  SandboxPolicy,
  SandboxPolicyResolution,
  SandboxPolicySource,
  SandboxScope,
} from "./policy.ts";

export { DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC } from "./dangerous.ts";

// Test-cleanup seam for the fire-and-forget dangerous-call state writes.
// The command path remains fire-and-forget; callers explicitly await this
// when they need every tracked write to settle.
export { drainDangerousCallWrites } from "./session.ts";

export {
  canonicalRepoKey,
  isProjectTrustedFailClosed,
} from "../_shared/project-trust.mjs";
export {
  scanBashSegments,
  scanBashSegmentsDetailed,
} from "../_shared/bash-segments.ts";
export type { BashSegmentScan } from "../_shared/bash-segments.ts";
