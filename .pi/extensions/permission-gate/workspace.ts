// Workspace/path policy for permission-gate. Paths are canonicalized
// component-by-component through the shared security-policy helper; keep the
// raw relative spelling at call sites where symlink/.. ordering matters.

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  normalize,
  relative,
  isAbsolute,
  join,
  basename,
  dirname,
  sep,
} from "node:path";
import { homedir, tmpdir, userInfo } from "node:os";
import { getAgentDir } from "../_shared/little-coder-settings.mjs";
import { normalizeWritePath } from "../_shared/normalize-write-path.ts";
import { getToolPath } from "../_shared/get-tool-path.ts";
import { scanBashSegmentsDetailed } from "../_shared/bash-segments.ts";
import { canonicalizePath } from "../_shared/security-policy.mjs";
import {
  createShellExpansionBudget,
  expandPathVariables,
  expandShellSegment,
  getShellVariable,
  type ShellExpansionBudget,
  type ShellVariables,
  type ShellWord,
} from "./path-expansion.ts";

export type ExternalFilePolicy = "deny" | "ask" | "accept";

export interface WorkspaceBoundaryConfig {
  externalFilePolicy: ExternalFilePolicy;
}

export interface ExternalAccessRequest {
  summary: string;
}

/**
 * Decision-local path and expansion state. Nothing here is module-global:
 * a fresh context is created for each top-level gate/tool decision and is
 * only reused by recursive work belonging to that same decision.
 */
interface CanonicalizationEntry {
  path: string | null;
  error: unknown;
}

export interface WorkspacePathCache {
  entries: Map<string, CanonicalizationEntry>;
  /** A filesystem mutation may have changed a previously proven path. */
  invalidated?: boolean;
}

export interface WorkspaceDecisionContext {
  paths: WorkspacePathCache;
  expansion: ShellExpansionBudget;
  /** An ln mutation in a scope whose readers may overlap or follow it. */
  lnMutationScope?: {
    segment: string;
  };
}

export function createWorkspaceDecisionContext(): WorkspaceDecisionContext {
  return {
    paths: { entries: new Map() },
    expansion: createShellExpansionBudget(),
  };
}

const MAX_CANONICALIZATION_ENTRIES = 4096;

function canonicalizationKey(cwd: string, rawPath: string): string {
  // canonicalizePath also consults the process cwd and tilde-related env
  // values. Include them so a decision can never reuse a result computed
  // under different resolution inputs.
  return JSON.stringify([
    process.cwd(),
    cwd,
    rawPath,
    process.env.HOME ?? null,
    process.env.OLDPWD ?? null,
  ]);
}

function cacheEntry(
  context: WorkspaceDecisionContext,
  key: string,
  entry: CanonicalizationEntry,
): void {
  if (
    context.paths.entries.has(key) ||
    context.paths.entries.size < MAX_CANONICALIZATION_ENTRIES
  )
    context.paths.entries.set(key, entry);
}

function rememberCanonicalPath(
  context: WorkspaceDecisionContext | undefined,
  cwd: string,
  rawPath: string,
  path: string,
): void {
  if (!context) return;
  const entry = { path, error: null };
  cacheEntry(context, canonicalizationKey(cwd, rawPath), entry);
  if (isAbsolute(rawPath))
    cacheEntry(context, canonicalizationKey(process.cwd(), rawPath), entry);
  if (isAbsolute(path)) {
    // Callers commonly canonicalize once through resolveWorkspacePath and
    // then pass that absolute result to several boundary helpers. Memoize
    // the canonical spelling too, without normalizing any raw `..` early.
    cacheEntry(context, canonicalizationKey(process.cwd(), path), entry);
    cacheEntry(context, canonicalizationKey(cwd, path), entry);
  }
}

function rememberCanonicalizationFailure(
  context: WorkspaceDecisionContext | undefined,
  cwd: string,
  rawPath: string,
  error: unknown,
): void {
  if (!context) return;
  cacheEntry(context, canonicalizationKey(cwd, rawPath), {
    path: null,
    error,
  });
}

function canonicalizeForDecision(
  cwd: string,
  rawPath: string,
  context?: WorkspaceDecisionContext,
): string {
  if (!context) return canonicalizePath(cwd, rawPath);
  if (context.paths.invalidated)
    throw new Error("filesystem changed during this decision");
  const key = canonicalizationKey(cwd, rawPath);
  const cached = context.paths.entries.get(key);
  if (cached) {
    if (cached.path !== null) return cached.path;
    throw cached.error;
  }
  try {
    const path = canonicalizePath(cwd, rawPath);
    rememberCanonicalPath(context, cwd, rawPath, path);
    return path;
  } catch (error) {
    rememberCanonicalizationFailure(context, cwd, rawPath, error);
    if (isAbsolute(rawPath))
      rememberCanonicalizationFailure(context, process.cwd(), rawPath, error);
    throw error;
  }
}

// Lazy (computed per call): getAgentDir() reads $PI_CODING_AGENT_DIR at call
// time, so tests can point the config at a hermetic agent dir.
const configPath = () =>
  join(getAgentDir(), "little-coder-workspace-boundary.json");
export const DEFAULT_CONFIG: WorkspaceBoundaryConfig = {
  externalFilePolicy: "ask",
};
export const POLICY_OPTIONS: ExternalFilePolicy[] = ["deny", "ask", "accept"];

let saveConfigQueue: Promise<void> = Promise.resolve();

export async function loadConfig(): Promise<WorkspaceBoundaryConfig> {
  try {
    const raw = JSON.parse(await readFile(configPath(), "utf8"));
    return {
      externalFilePolicy: POLICY_OPTIONS.includes(raw.externalFilePolicy)
        ? raw.externalFilePolicy
        : DEFAULT_CONFIG.externalFilePolicy,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(
  config: WorkspaceBoundaryConfig,
): Promise<void> {
  const snapshot = JSON.stringify(config, null, 2) + "\n";
  const path = configPath();
  const write = async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, snapshot, "utf8");
  };
  // Keep the tail resolved even when this caller's write fails. Otherwise a
  // single rejected save becomes the predecessor of every later save and
  // prevents all subsequent writes from running.
  const operation = saveConfigQueue.then(write, write);
  saveConfigQueue = operation.catch(() => {});
  return operation;
}

/**
 * Guarded-secret path patterns mirrored from the write guard's H1 set
 * (.pi/extensions/security/index.ts protected-path regexes) WITHOUT the
 * .git/ and node_modules/ subtrees: tools may READ those freely, but no
 * file matching these should be readable through a pre-approved bash
 * command without a prompt. Kept in sync with the security layer on
 * purpose (.env.example stays exempt, exactly like H1 does).
 */
const GUARDED_SECRET_PATH_RES: readonly RegExp[] = [
  /(^|\/)\.env($|\.(?!example$))/,
  /(^|\/)\.dev\.vars($|\.[^/]+$)/,
  /\.pem$/,
  /\.key$/,
  /(^|\/)id_rsa$/,
  /(^|\/)id_ed25519$/,
  /(^|\/)id_ecdsa$/,
  /(^|\/)\.ssh\//,
  /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
  /(^|\/)credentials/i,
];

export function isGuardedSecretPath(absPath: string): boolean {
  return GUARDED_SECRET_PATH_RES.some((re) => re.test(absPath));
}

function absoluteCwd(cwd: string): string {
  return isAbsolute(cwd) ? cwd : `${process.cwd()}${sep}${cwd || "."}`;
}

/** Resolve a login name without executing a shell or trusting $HOME for ~user. */
function homeForUser(username: string): string {
  try {
    for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const fields = line.split(":");
      if (fields[0] === username && fields[5]) return fields[5];
    }
  } catch {
    // Fall through to the current user's home below.
  }
  try {
    if (userInfo().username === username) return homedir();
  } catch {
    // An unknown user is unresolved; the cd check fails closed.
  }
  throw new Error(`unknown home directory for ~${username}`);
}

/**
 * Expand the leading tilde forms accepted by bash's cd. Keep the remainder
 * raw so canonicalizePath can resolve symlinks before following `..`.
 * Unknown users and an unset OLDPWD are unresolved and fail closed.
 */
export function expandCdPath(
  arg: string,
  cwd: string,
  oldPwd: string | null = process.env.OLDPWD ?? null,
  variables?: ShellVariables,
  quoted = false,
  emptyIsHome = false,
  cdDash = true,
  context?: WorkspaceDecisionContext,
): string {
  const decisionContext = context ?? createWorkspaceDecisionContext();
  if (quoted && arg.startsWith("~"))
    throw new Error(
      "quoted tilde is literal and cannot be proven as a cd home",
    );
  if (
    !quoted &&
    arg.startsWith("~") &&
    arg !== "~-" &&
    !arg.startsWith("~-/")
  ) {
    const namedUser = /^~([A-Za-z0-9_.-]+)(\/.*)?$/.exec(arg);
    if (namedUser) homeForUser(namedUser[1]);
  }
  if (arg === "-" || arg === "~-" || arg.startsWith("~-/")) {
    const old = getShellVariable("OLDPWD", {
      cwd,
      oldPwd,
      env: process.env,
      variables,
    });
    if (!old.set) throw new Error("OLDPWD is not available");
  }
  // Reuse the lossless word expander through a synthetic cd command. This
  // preserves quoted empty words and removes empty unquoted expansions before
  // deciding whether cd has a target.
  const scan = scanBashSegmentsDetailed(`cd ${arg}`, true);
  if (
    scan.kind !== "segments" ||
    scan.segments.length !== 1 ||
    !scan.rawSegments?.[0]
  )
    throw new Error(`cannot resolve cd target "${arg}"`);
  const expanded = expandShellSegment(scan.rawSegments[0], {
    cwd,
    oldPwd,
    env: process.env,
    variables,
    budget: decisionContext.expansion,
  });
  if (!expanded || expanded.redirects.length > 0) {
    // fd-only redirects are harmless to cd's operand list; file redirects
    // are handled by the structural scanner before this helper is called.
    if (!expanded || expanded.redirects.some((r) => !r.fdDup))
      throw new Error(`cannot resolve cd target "${arg}"`);
  }
  if (expanded.words.some((word) => /[*?\[]/.test(word.text)))
    throw new Error("globbed cd target is ambiguous");
  const targets = expanded.words.slice(1);
  if (targets.length > 1)
    throw new Error(`cd target "${arg}" expands to multiple words`);
  if (targets.length === 0) {
    if (arg === "" && quoted) return absoluteCwd(cwd);
    if (arg === "" || (emptyIsHome && !quoted)) {
      const home = cdVariable("HOME", cwd, oldPwd, variables);
      if (home === null) throw new Error("HOME is not available");
      return home === "" ? absoluteCwd(cwd) : home;
    }
    if (!cdDash && arg !== "" && !quoted)
      throw new Error("empty unquoted expansion has no path operand");
    return absoluteCwd(cwd);
  }
  if (cdDash && targets[0].text.startsWith("-") && targets[0].text !== "-")
    throw new Error("cd options are not modeled");
  if (
    cdDash &&
    targets[0].text !== "" &&
    !isAbsolute(targets[0].text) &&
    targets[0].text !== "-" &&
    targets[0].text !== "." &&
    targets[0].text !== ".." &&
    !targets[0].text.startsWith("./") &&
    !targets[0].text.startsWith("../")
  ) {
    const cdpath = expandPathVariables("$CDPATH", {
      cwd,
      oldPwd,
      env: process.env,
      variables,
      budget: decisionContext.expansion,
      ignoreLegacyMarkers: true,
    });
    if (cdpath === null || cdpath !== "")
      throw new Error("CDPATH makes the cd target ambiguous");
  }
  if (!cdDash && targets[0].text === "-") return `${absoluteCwd(cwd)}${sep}-`;
  return cdExpandedTarget(targets[0], cwd, oldPwd, variables);
}

function cdVariable(
  name: "HOME" | "OLDPWD",
  cwd: string,
  oldPwd: string | null,
  variables?: ShellVariables,
): string | null {
  const value = getShellVariable(name, {
    cwd,
    oldPwd,
    env: process.env,
    variables,
  });
  return value.set ? value.value : null;
}

/** Resolve an already-expanded cd word. Parameter and tilde expansion have
 * already happened in expandShellSegment; only cd's special bare '-' remains. */
function cdExpandedTarget(
  arg: ShellWord | undefined,
  cwd: string,
  oldPwd: string | null,
  variables?: ShellVariables,
): string {
  if (!arg) {
    const home = cdVariable("HOME", cwd, oldPwd, variables);
    if (home === null) throw new Error("HOME is not available");
    return home === "" ? absoluteCwd(cwd) : home;
  }
  if (arg.text === "") return absoluteCwd(cwd); // quoted empty cd is a no-op
  if (arg.text === "-") {
    const old = cdVariable("OLDPWD", cwd, oldPwd, variables);
    if (old === null) throw new Error("OLDPWD is not available");
    return old === "" ? absoluteCwd(cwd) : old;
  }
  if (arg.text.startsWith("~")) {
    // A quoted/escaped tilde, or one produced by a parameter value, is a
    // literal component. An original unquoted tilde was expanded by the
    // lexer and cannot normally remain here.
    if (arg.tildeExpanded !== true)
      return `${absoluteCwd(cwd)}${sep}${arg.text}`;
    throw new Error("ambiguous tilde produced by expansion");
  }
  return isAbsolute(arg.text)
    ? arg.text
    : `${absoluteCwd(cwd)}${sep}${arg.text}`;
}

/** Resolve the target of a leading cd chain, or null when it is invalid. */
export function resolveCdTarget(
  command: string,
  cwd: string,
  oldPwd: string | null = process.env.OLDPWD ?? null,
  variables?: ShellVariables,
  context?: WorkspaceDecisionContext,
): string | null {
  const decisionContext = context ?? createWorkspaceDecisionContext();
  try {
    const scan = scanBashSegmentsDetailed(command, true);
    if (scan.kind !== "segments" || !scan.rawSegments?.length) return null;
    const expanded = expandShellSegment(scan.rawSegments[0], {
      cwd,
      oldPwd,
      env: process.env,
      variables,
      budget: decisionContext.expansion,
    });
    if (!expanded || expanded.words[0]?.text !== "cd") return null;
    if (expanded.words.some((word) => /[*?\[]/.test(word.text))) return null;
    const targets = expanded.words.slice(1);
    if (targets.length > 1) return null;
    const rawTarget = targets[0];
    if (rawTarget && rawTarget.text.startsWith("-") && rawTarget.text !== "-")
      return null;
    if (
      rawTarget &&
      rawTarget.text !== "" &&
      !isAbsolute(rawTarget.text) &&
      rawTarget.text !== "-" &&
      rawTarget.text !== "." &&
      rawTarget.text !== ".." &&
      !rawTarget.text.startsWith("./") &&
      !rawTarget.text.startsWith("../")
    ) {
      const cdpath = expandPathVariables("$CDPATH", {
        cwd,
        oldPwd,
        env: process.env,
        variables,
        budget: decisionContext.expansion,
        ignoreLegacyMarkers: true,
      });
      // CDPATH can select a different directory for a relative cd operand.
      // Unless it is empty, the ordinary cwd/relative proof is insufficient.
      if (cdpath === null || cdpath !== "") return null;
    }
    // Keep the raw target until canonicalizePath has resolved each component;
    // path.resolve here would erase a symlink before its `..`.
    const target = cdExpandedTarget(targets[0], cwd, oldPwd, variables);
    const base = isAbsolute(target) ? process.cwd() : cwd || process.cwd();
    return normalize(canonicalizeForDecision(base, target, decisionContext));
  } catch {
    // A symlink loop, unknown ~user, or missing OLDPWD must not turn a cd
    // chain into an allow by falling back to the old lexical spelling.
    return null;
  }
}

export function isNoopCd(
  command: string,
  cwd: string,
  oldPwd: string | null = process.env.OLDPWD ?? null,
  variables?: ShellVariables,
  context?: WorkspaceDecisionContext,
): boolean {
  const decisionContext = context ?? createWorkspaceDecisionContext();
  const normalizedTarget = resolveCdTarget(
    command,
    cwd,
    oldPwd,
    variables,
    decisionContext,
  );
  if (normalizedTarget === null) return false;
  try {
    const normalizedCwd = normalize(
      canonicalizeForDecision(process.cwd(), cwd, decisionContext),
    );
    return isWithinWorkspace(normalizedCwd, normalizedTarget, decisionContext);
  } catch {
    return false;
  }
}

export function resolveWorkspacePath(
  inputPath: string,
  cwd: string,
  context?: WorkspaceDecisionContext,
): string {
  try {
    return canonicalizeForDecision(cwd, inputPath, context);
  } catch (error) {
    // Keep the raw spelling (including link/..) on the error path. Downstream
    // workspace checks will fail closed instead of collapsing the components
    // and accidentally approving an external target.
    let fallback: string;
    if (inputPath === "~") fallback = homedir();
    else if (inputPath.startsWith("~/"))
      fallback = `${homedir()}${sep}${inputPath.slice(2)}`;
    else if (isAbsolute(inputPath)) fallback = inputPath;
    else {
      const base = isAbsolute(cwd) ? cwd : `${process.cwd()}${sep}${cwd}`;
      fallback = `${base}${sep}${inputPath}`;
    }
    // The fallback is deliberately not a canonical success. Remember the
    // failure under that spelling too, so a later boundary check cannot
    // accidentally canonicalize the raw fallback and turn it into an allow.
    rememberCanonicalizationFailure(context, process.cwd(), fallback, error);
    rememberCanonicalizationFailure(context, cwd, fallback, error);
    return fallback;
  }
}

/**
 * True when `target` is `root` itself or inside it. Both raw paths are
 * canonicalized component by component, so a symlink is resolved before a
 * following `..` is applied. This also handles a not-yet-existing final
 * destination below an outside symlink. If canonicalization itself fails
 * (for example a symlink loop), return false rather than collapsing the raw
 * components and accidentally allowing an external target.
 */
export function isWithinWorkspace(
  root: string,
  target: string,
  context?: WorkspaceDecisionContext,
): boolean {
  const within = (r: string, t: string) => {
    const rel = relative(r, t);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  try {
    return within(
      canonicalizeForDecision(process.cwd(), root, context),
      canonicalizeForDecision(process.cwd(), target, context),
    );
  } catch {
    // Missing leaves are handled by canonicalizePath itself. Any other
    // resolution failure is fail-closed, never a lexical allow.
    return false;
  }
}

const MAX_BRACE_EXPANSIONS = 256;
const MAX_BRACE_STEPS = 2048;

interface BraceExpansion {
  patterns: string[];
  overflow: boolean;
}

/** Find the first balanced, unescaped brace group. Ranges and literal braces
 * are left alone unless they contain an expandable nested group. */
function braceGroup(value: string): {
  open: number;
  close: number;
  body: string;
} | null {
  let open = -1;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (value[i] === "}" && depth > 0) {
      depth--;
      if (depth === 0 && open >= 0) {
        return { open, close: i, body: value.slice(open + 1, i) };
      }
    }
  }
  return null;
}

/** Split only top-level commas; commas in nested brace groups belong to that
 * group's alternatives. */
function braceAlternatives(body: string): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") {
      i++;
      continue;
    }
    if (body[i] === "{") depth++;
    else if (body[i] === "}" && depth > 0) depth--;
    else if (body[i] === "," && depth === 0) {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  out.push(body.slice(start));
  return out;
}

function expandBracePatternsDetailed(pattern: string): BraceExpansion {
  let overflow = false;
  let steps = 0;
  const expand = (value: string): string[] => {
    if (++steps > MAX_BRACE_STEPS) {
      overflow = true;
      return [value];
    }
    const group = braceGroup(value);
    if (!group) return [value];
    const { open, close, body } = group;
    const prefix = value.slice(0, open);
    const suffix = value.slice(close + 1);
    const suffixes = expand(suffix);
    const alternatives = braceAlternatives(body);

    if (alternatives.length === 1) {
      // A range such as {1..3} is not a list of alternatives. If a nested
      // group did expand, however, its alternatives still need validation.
      const bodies = expand(body);
      if (bodies.length === 1 && bodies[0] === body) {
        return suffixes.map((s) => prefix + value.slice(open, close + 1) + s);
      }
      const out: string[] = [];
      for (const expandedBody of bodies) {
        for (const expandedSuffix of suffixes) {
          if (out.length >= MAX_BRACE_EXPANSIONS) {
            overflow = true;
            return out;
          }
          // Removing the non-list outer braces also makes a nested absolute
          // alternative visible to the absolute-pattern check.
          out.push(prefix + expandedBody + expandedSuffix);
        }
      }
      return out;
    }

    const out: string[] = [];
    for (const alternative of alternatives) {
      for (const expandedAlternative of expand(alternative)) {
        for (const expandedSuffix of suffixes) {
          if (out.length >= MAX_BRACE_EXPANSIONS) {
            overflow = true;
            return out;
          }
          out.push(prefix + expandedAlternative + expandedSuffix);
        }
      }
    }
    return out;
  };
  return { patterns: expand(pattern), overflow };
}

/** Expand comma brace alternatives for policy inspection. The expansion is
 * bounded so a hostile pattern cannot cause exponential work. */
export function expandBracePatterns(pattern: string): string[] {
  try {
    return expandBracePatternsDetailed(pattern).patterns;
  } catch {
    // A pathological nesting depth must not turn policy inspection into an
    // exception. The caller treats that as an unsafe pattern.
    return [pattern];
  }
}

function hasAbsoluteBracePattern(pattern: string): boolean {
  try {
    const expanded = expandBracePatternsDetailed(pattern);
    // Overflow is fail-closed: there may be an absolute alternative that was
    // not materialized because of the expansion budget.
    return expanded.overflow || expanded.patterns.some((p) => isAbsolute(p));
  } catch {
    return true;
  }
}

export function hasParentTraversal(value: string): boolean {
  try {
    const expanded = expandBracePatternsDetailed(value);
    if (
      expanded.overflow ||
      expanded.patterns.some((p) => p.split(/[\\/]+/).includes(".."))
    ) {
      return true;
    }
    // Malformed brace syntax can hide a `..` alternative from the expander.
    // Split brace/comma delimiters as a conservative second pass; numeric
    // ranges such as {1..3} do not produce a standalone `..` token.
    return /[{}]/.test(value) && value.split(/[\\/,{}]+/).includes("..");
  } catch {
    return true;
  }
}

export function isWithinDefaultAllowedTmp(
  target: string,
  context?: WorkspaceDecisionContext,
): boolean {
  // Pass raw paths through: path.resolve before isWithinWorkspace would
  // collapse a symlink/.. pair before the canonical check can see it.
  return isWithinWorkspace(tmpdir(), target, context);
}

export function isTrustedToolTempFilePath(
  target: string,
  context?: WorkspaceDecisionContext,
): boolean {
  try {
    const canonicalTarget = canonicalizeForDecision(
      process.cwd(),
      target,
      context,
    );
    const canonicalTmpDir = canonicalizeForDecision(
      process.cwd(),
      tmpdir(),
      context,
    );
    if (!isWithinWorkspace(canonicalTmpDir, canonicalTarget, context))
      return false;
    const fileName = basename(canonicalTarget);
    return /^pi-bash-[^.]+\.log$/i.test(fileName);
  } catch {
    return false;
  }
}

export function isTrustedToolTempGlob(
  base: string,
  pattern: string,
  context?: WorkspaceDecisionContext,
): boolean {
  try {
    const canonicalBase = canonicalizeForDecision(process.cwd(), base, context);
    const canonicalTmpDir = canonicalizeForDecision(
      process.cwd(),
      tmpdir(),
      context,
    );
    if (canonicalBase !== canonicalTmpDir) return false;
    return /^pi-bash-.*\.log$/i.test(pattern) && !hasParentTraversal(pattern);
  } catch {
    return false;
  }
}

export function isWithinUserSkillsRoot(
  target: string,
  context?: WorkspaceDecisionContext,
): boolean {
  const root =
    process.env.LITTLE_CODER_USER_SKILLS_DIR ||
    join(homedir(), ".pi", "skills");
  return isWithinWorkspace(root, target, context);
}

export function getExternalWorkspaceAccess(
  toolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string,
  context?: WorkspaceDecisionContext,
): ExternalAccessRequest | null {
  if (!input || typeof input !== "object") return null;
  const decisionContext = context ?? createWorkspaceDecisionContext();

  if (toolName === "read") {
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = resolveWorkspacePath(path, cwd, decisionContext);
    if (
      isWithinDefaultAllowedTmp(resolved, decisionContext) ||
      isTrustedToolTempFilePath(resolved, decisionContext) ||
      isWithinUserSkillsRoot(resolved, decisionContext)
    )
      return null;
    return isWithinWorkspace(cwd, resolved, decisionContext)
      ? null
      : { summary: resolved };
  }

  if (toolName === "edit") {
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = resolveWorkspacePath(path, cwd, decisionContext);
    if (
      isWithinDefaultAllowedTmp(resolved, decisionContext) ||
      isWithinUserSkillsRoot(resolved, decisionContext)
    )
      return null;
    return isWithinWorkspace(cwd, resolved, decisionContext)
      ? null
      : { summary: resolved };
  }

  if (toolName === "write" || toolName === "delete") {
    // delete mirrors write exactly: same dual path keys, same
    // normalizeWritePath /bare → cwd rewrite, same tmp/skills exceptions,
    // same realpath-based workspace check.
    const path = getToolPath(input);
    if (!path) return null;
    const normalized = normalizeWritePath(path, cwd);
    // normalizeWritePath uses path.join for relative inputs, which would
    // collapse link/.. before the canonical workspace check. Preserve the
    // raw relative spelling (apart from its intentional /<bare> rewrite)
    // and let resolveWorkspacePath resolve symlinks component by component.
    const rawPath =
      normalized.rewrittenFrom === undefined && !isAbsolute(path)
        ? path === "~" || path.startsWith("~/")
          ? path
          : cwd
            ? `${cwd}${sep}${path}`
            : path
        : normalized.path;
    const resolved = resolveWorkspacePath(rawPath, cwd, decisionContext);
    if (
      isWithinDefaultAllowedTmp(resolved, decisionContext) ||
      isWithinUserSkillsRoot(resolved, decisionContext)
    )
      return null;
    return isWithinWorkspace(cwd, resolved, decisionContext)
      ? null
      : { summary: resolved };
  }

  if (toolName === "grep") {
    // Directory tools fall back to "." (cwd) when no path key is given —
    // the ?? here is that fallback, not part of the getToolPath contract.
    const baseInput = getToolPath(input) ?? ".";
    const base = resolveWorkspacePath(baseInput, cwd, decisionContext);
    if (
      isWithinDefaultAllowedTmp(base, decisionContext) ||
      isWithinUserSkillsRoot(base, decisionContext)
    )
      return null;
    return isWithinWorkspace(cwd, base, decisionContext)
      ? null
      : { summary: base };
  }

  if (toolName === "findRead" || toolName === "glob") {
    const baseInput = getToolPath(input) ?? ".";
    const base = resolveWorkspacePath(baseInput, cwd, decisionContext);
    const pattern = typeof input.pattern === "string" ? input.pattern : "";
    // findRead/glob only LIST + READ files under base; tmp roots, the
    // bash-tool temp-output glob shapes, and the user's skills root stay
    // prompt-free (see isTrustedToolTempGlob). The "glob" tool previously
    // had NO branch at all: its base and pattern were never boundary-
    // checked, so `glob path=~/.ssh pattern=*` listed private keys
    // prompt-free. Same trust set now covers both tools.
    const trustedBase =
      isWithinDefaultAllowedTmp(base, decisionContext) ||
      isTrustedToolTempGlob(base, pattern, decisionContext) ||
      isWithinUserSkillsRoot(base, decisionContext);
    if (!trustedBase && !isWithinWorkspace(cwd, base, decisionContext)) {
      return { summary: base };
    }
    // A pattern may not smuggle the match outside base: `..` traversal,
    // or an ABSOLUTE pattern (node's fs.glob matches absolute patterns
    // against the filesystem, ignoring the base — `pattern=/etc/**` listed
    // /etc from an in-workspace call). Expand brace alternatives BEFORE
    // checking them: `{a,..}/x` is the same escape as `../x`, and an
    // absolute alternative such as `{src,/etc}/x` ignores base too.
    if (pattern && hasParentTraversal(pattern)) {
      return { summary: `${base} (pattern escapes base: ${pattern})` };
    }
    if (pattern && hasAbsoluteBracePattern(pattern)) {
      return {
        summary: `${base} (absolute pattern ignores base: ${pattern})`,
      };
    }
    // The actual match-level realpath check lives in extra-tools' glob
    // implementation; the base exceptions above do not exempt a symlink
    // match from that check.
    return null;
  }

  return null;
}
