// Workspace/path policy for permission-gate. Paths are canonicalized
// component-by-component through the shared security-policy helper; keep the
// raw relative spelling at call sites where symlink/.. ordering matters.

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
import { homedir, tmpdir } from "node:os";
import { getAgentDir } from "../_shared/little-coder-settings.mjs";
import { normalizeWritePath } from "../_shared/normalize-write-path.ts";
import { getToolPath } from "../_shared/get-tool-path.ts";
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
  saveConfigQueue = saveConfigQueue.then(async () => {
    await mkdir(dirname(configPath()), { recursive: true });
    await writeFile(configPath(), snapshot, "utf8");
  });
  return saveConfigQueue;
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

export function isNoopCd(command: string, cwd: string): boolean {
  const trimmed = command.trim();
  // Only horizontal whitespace may separate `cd` from its target: the `s`
  // flag lets the capture span newlines (a `cd` chained to a multi-line
  // remainder), but a newline right after `cd` (or its whitespace) ends the
  // cd parse — that is a bare `cd` (target = $HOME), and the next line is
  // NOT the target. The target is cut at the first &&/;/newline below; the
  // capture is split BEFORE trimming, so a leading newline keeps the target
  // empty instead of becoming the next line's first word.
  const cdMatch = trimmed.match(/^cd[ \t]+(.*)$/s) ?? trimmed.match(/^cd$/);
  if (!cdMatch) return false;

  const arg = (cdMatch[1] ?? "").split(/[ \t]*&&|;|\n/)[0].trim();
  try {
    // Keep the raw target until canonicalizePath has resolved each
    // component; path.resolve here would erase a symlink before its `..`.
    const target = expandCdPath(arg, cwd);
    const normalizedTarget = normalize(canonicalizePath(process.cwd(), target));
    const normalizedCwd = normalize(canonicalizePath(process.cwd(), cwd));
    return isWithinWorkspace(normalizedCwd, normalizedTarget);
  } catch {
    // A symlink loop or another resolution failure must not turn a cd chain
    // into an allow by falling back to the old lexical spelling.
    return false;
  }
}

function expandCdPath(arg: string, cwd: string): string {
  if (arg === "" || arg === "~") return homedir();
  if (arg.startsWith("~/")) return `${homedir()}${sep}${arg.slice(2)}`;
  if (arg.startsWith("~"))
    return `${homedir()}${sep}${arg.slice(1).replace(/^\/?/, "./")}`;
  // Do not path.resolve here: isNoopCd canonicalizes the raw components.
  return isAbsolute(arg) ? arg : cwd ? `${cwd}${sep}${arg}` : arg;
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

export function hasParentTraversal(value: string): boolean {
  return value.split(/[\\/]+/).includes("..");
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
    if (
      isWithinDefaultAllowedTmp(base) ||
      isTrustedToolTempGlob(base, pattern) ||
      isWithinUserSkillsRoot(base)
    )
      return null;
    if (!isWithinWorkspace(cwd, base)) return { summary: base };
    // A pattern may not smuggle the match outside base: `..` traversal,
    // or an ABSOLUTE pattern (node's fs.glob matches absolute patterns
    // against the filesystem, ignoring the base — `pattern=/etc/**` listed
    // /etc from an in-workspace call). Brace entries containing `..`
    // (`{a,..}/x`) share hasParentTraversal's token-scan miss — known
    // residual, vanishingly rare.
    if (pattern && hasParentTraversal(pattern)) {
      return { summary: `${base} (pattern escapes base: ${pattern})` };
    }
    if (pattern && isAbsolute(pattern)) {
      return {
        summary: `${base} (absolute pattern ignores base: ${pattern})`,
      };
    }
  }

  return null;
}
