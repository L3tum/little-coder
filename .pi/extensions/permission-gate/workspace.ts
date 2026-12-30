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
import { scanBashSegments } from "../_shared/bash-segments.ts";
import { canonicalizePath } from "../_shared/security-policy.mjs";

export type ExternalFilePolicy = "deny" | "ask" | "accept";

export interface WorkspaceBoundaryConfig {
  externalFilePolicy: ExternalFilePolicy;
}

export interface ExternalAccessRequest {
  summary: string;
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

/** Extract the plain path argument from a leading cd command. */
function cdArgument(command: string): string | null {
  const trimmed = command.trim();
  // Only horizontal whitespace may separate `cd` from its target: the `s`
  // flag lets the capture span newlines (a `cd` chained to a multi-line
  // remainder), but a newline right after `cd` (or its whitespace) ends the
  // cd parse — that is a bare `cd` (target = $HOME), and the next line is
  // NOT the target. The target is cut at the first &&/;/newline below; the
  // capture is split BEFORE trimming, so a leading newline keeps the target
  // empty instead of becoming the next line's first word.
  const cdMatch = trimmed.match(/^cd[ \t]+(.*)$/s) ?? trimmed.match(/^cd$/);
  if (!cdMatch) return null;
  const rawTarget = (cdMatch[1] ?? "").split(/[ \t]*&&|;|\n/)[0].trim();
  // Use the structural scanner to remove redirections from the cd head. The
  // raw target is retained as a fallback for malformed/unsupported forms;
  // the policy's own scan remains authoritative for those forms.
  const head = trimmed.split(/\s*(?:&&|;|\n)/)[0];
  const scanned = scanBashSegments(head);
  if (scanned?.length === 1) {
    const segment = scanned[0].trim();
    const cdSegment = segment.match(/^cd(?:[ \t]+(.*))?$/s);
    if (cdSegment) {
      const normalizedTarget = (cdSegment[1] ?? "").trim();
      if (!/[<>]/.test(rawTarget)) return rawTarget;
      // Scanner normalization removes quotes. Only use it for a plain,
      // unquoted target; complex quoted/escaped targets fail closed rather
      // than accidentally expanding a quoted tilde or losing a raw path.
      if (!/['"\\]/.test(rawTarget)) return normalizedTarget;
      return null;
    }
  }
  // A redirect-bearing head that did not scan as one plain cd is not a
  // trustworthy path chain. Let the ordinary gate reject it instead of
  // treating redirect text as a directory name.
  if (/[<>]/.test(rawTarget)) return null;
  return rawTarget;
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
): string {
  if (arg === "" || arg === "~") return homedir();
  if (arg.startsWith("~/")) return `${homedir()}${sep}${arg.slice(2)}`;
  if (arg === "~+" || arg.startsWith("~+/")) {
    const base = absoluteCwd(cwd);
    return arg === "~+" ? base : `${base}${sep}${arg.slice(3)}`;
  }
  if (arg === "-" || arg === "~-" || arg.startsWith("~-/")) {
    const old = oldPwd;
    if (!old) throw new Error("OLDPWD is not available");
    return arg === "~-" || arg === "-" ? old : `${old}${sep}${arg.slice(3)}`;
  }
  const namedUser = /^~([A-Za-z0-9_.-]+)(\/.*)?$/.exec(arg);
  if (namedUser) {
    const home = homeForUser(namedUser[1]);
    return namedUser[2] ? `${home}${namedUser[2]}` : home;
  }
  if (arg.startsWith("~"))
    throw new Error(`cannot resolve cd tilde prefix in "${arg}"`);
  // Do not normalize here: isNoopCd/resolveCdTarget canonicalize each raw
  // component, including symlink/.. ordering.
  return isAbsolute(arg) ? arg : cwd ? `${absoluteCwd(cwd)}${sep}${arg}` : arg;
}

/** Resolve the target of a leading plain cd chain, or null when it is invalid. */
export function resolveCdTarget(
  command: string,
  cwd: string,
  oldPwd: string | null = process.env.OLDPWD ?? null,
): string | null {
  try {
    const arg = cdArgument(command);
    if (arg === null) return null;
    // Keep the raw target until canonicalizePath has resolved each component;
    // path.resolve here would erase a symlink before its `..`.
    const target = expandCdPath(arg, cwd, oldPwd);
    const base = isAbsolute(target) ? process.cwd() : cwd || process.cwd();
    return normalize(canonicalizePath(base, target));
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
): boolean {
  const normalizedTarget = resolveCdTarget(command, cwd, oldPwd);
  if (normalizedTarget === null) return false;
  try {
    const normalizedCwd = normalize(canonicalizePath(process.cwd(), cwd));
    return isWithinWorkspace(normalizedCwd, normalizedTarget);
  } catch {
    return false;
  }
}

export function resolveWorkspacePath(inputPath: string, cwd: string): string {
  try {
    return canonicalizePath(cwd, inputPath);
  } catch {
    // Keep the raw spelling (including link/..) on the error path. Downstream
    // workspace checks will fail closed instead of collapsing the components
    // and accidentally approving an external target.
    if (inputPath === "~") return homedir();
    if (inputPath.startsWith("~/"))
      return `${homedir()}${sep}${inputPath.slice(2)}`;
    if (isAbsolute(inputPath)) return inputPath;
    const base = isAbsolute(cwd) ? cwd : `${process.cwd()}${sep}${cwd}`;
    return `${base}${sep}${inputPath}`;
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
export function isWithinWorkspace(root: string, target: string): boolean {
  const within = (r: string, t: string) => {
    const rel = relative(r, t);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  try {
    return within(
      canonicalizePath(process.cwd(), root),
      canonicalizePath(process.cwd(), target),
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

export function isWithinDefaultAllowedTmp(target: string): boolean {
  // Pass raw paths through: path.resolve before isWithinWorkspace would
  // collapse a symlink/.. pair before the canonical check can see it.
  return isWithinWorkspace(tmpdir(), target);
}

export function isTrustedToolTempFilePath(target: string): boolean {
  try {
    const canonicalTarget = canonicalizePath(process.cwd(), target);
    const canonicalTmpDir = canonicalizePath(process.cwd(), tmpdir());
    if (!isWithinWorkspace(canonicalTmpDir, canonicalTarget)) return false;
    const fileName = basename(canonicalTarget);
    return /^pi-bash-[^.]+\.log$/i.test(fileName);
  } catch {
    return false;
  }
}

export function isTrustedToolTempGlob(base: string, pattern: string): boolean {
  try {
    const canonicalBase = canonicalizePath(process.cwd(), base);
    const canonicalTmpDir = canonicalizePath(process.cwd(), tmpdir());
    if (canonicalBase !== canonicalTmpDir) return false;
    return /^pi-bash-.*\.log$/i.test(pattern) && !hasParentTraversal(pattern);
  } catch {
    return false;
  }
}

export function isWithinUserSkillsRoot(target: string): boolean {
  const root =
    process.env.LITTLE_CODER_USER_SKILLS_DIR ||
    join(homedir(), ".pi", "skills");
  return isWithinWorkspace(root, target);
}

export function getExternalWorkspaceAccess(
  toolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string,
): ExternalAccessRequest | null {
  if (!input || typeof input !== "object") return null;

  if (toolName === "read") {
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = resolveWorkspacePath(path, cwd);
    if (
      isWithinDefaultAllowedTmp(resolved) ||
      isTrustedToolTempFilePath(resolved) ||
      isWithinUserSkillsRoot(resolved)
    )
      return null;
    return isWithinWorkspace(cwd, resolved) ? null : { summary: resolved };
  }

  if (toolName === "edit") {
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = resolveWorkspacePath(path, cwd);
    if (isWithinDefaultAllowedTmp(resolved) || isWithinUserSkillsRoot(resolved))
      return null;
    return isWithinWorkspace(cwd, resolved) ? null : { summary: resolved };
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
    const resolved = resolveWorkspacePath(rawPath, cwd);
    if (isWithinDefaultAllowedTmp(resolved) || isWithinUserSkillsRoot(resolved))
      return null;
    return isWithinWorkspace(cwd, resolved) ? null : { summary: resolved };
  }

  if (toolName === "grep") {
    // Directory tools fall back to "." (cwd) when no path key is given —
    // the ?? here is that fallback, not part of the getToolPath contract.
    const baseInput = getToolPath(input) ?? ".";
    const base = resolveWorkspacePath(baseInput, cwd);
    if (isWithinDefaultAllowedTmp(base) || isWithinUserSkillsRoot(base))
      return null;
    return isWithinWorkspace(cwd, base) ? null : { summary: base };
  }

  if (toolName === "findRead" || toolName === "glob") {
    const baseInput = getToolPath(input) ?? ".";
    const base = resolveWorkspacePath(baseInput, cwd);
    const pattern = typeof input.pattern === "string" ? input.pattern : "";
    // findRead/glob only LIST + READ files under base; tmp roots, the
    // bash-tool temp-output glob shapes, and the user's skills root stay
    // prompt-free (see isTrustedToolTempGlob). The "glob" tool previously
    // had NO branch at all: its base and pattern were never boundary-
    // checked, so `glob path=~/.ssh pattern=*` listed private keys
    // prompt-free. Same trust set now covers both tools.
    const trustedBase =
      isWithinDefaultAllowedTmp(base) ||
      isTrustedToolTempGlob(base, pattern) ||
      isWithinUserSkillsRoot(base);
    if (!trustedBase && !isWithinWorkspace(cwd, base)) {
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
