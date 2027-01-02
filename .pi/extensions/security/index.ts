// Source: https://github.com/michalvavra/agents/blob/main/agents/pi/extensions/security.ts
// Integrated for little-coder; keep this source marker for future updates.
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { getToolPath } from "../_shared/get-tool-path.ts";
// The attention cue (terminal bell + optional audio) — the SAME idiom the
// permission-gate uses for its ask prompts, so every security prompt rings
// the same notification as a gate prompt (TUI only, best-effort).
import { playCue, readAudioCluesSettings } from "../_shared/audio-cues.ts";
// Per-process human-wait marker (shared with the tool-timeout and
// concurrency extensions): every interactive security confirm marks the
// in-flight call as "blocked on a human" for the duration of the prompt,
// so limits stop counting against it.
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";
// /away is shared with the permission gate: no security confirm may open
// while the user is away. The gate handles the ordinary bash decision; this
// layer handles its independent destructive/protected-path confirmations.
import { awayDangerousNote, getAwayMode } from "../_shared/away-state.mjs";
// Shared security-policy resolution (little_coder.security.*): the
// per-prefix policies (the unified home of the old bash_allow allowlist)
// and the per-path policies consulted by the shell-write (H1) block and
// the write/edit/delete checks.
import {
  canonicalizePath,
  effectivePathPolicies,
  effectivePrefixPolicy,
  effectivePrefixPolicyForSources,
  loadSecurityViews,
  normalizePathPolicyKey,
  parsePrefixDoc,
  parseSecurityPolicy,
  serializePrefixDoc,
  type PathPolicyView,
  type PrefixScopeMap,
  type SecurityPolicy,
  type SecurityViews,
} from "../_shared/security-policy.mjs";
// Per-session security state: the override store (/insecure-session shares
// it with the gate's /sandbox-session) and the gate-approval marker the
// bash channel consumes to suppress the destructive double-prompt.
import {
  clearSecuritySessionOverrides,
  consumeGateApproval,
  readSecuritySessionOverrides,
  sweepSecurityApprovalDir,
  writeSecuritySessionOverrides,
} from "../_shared/security-session.mjs";
// Settings readers/writers: the per-key resolution input, the user-global
// file (updateGlobalSettings), the project file (updateSettingsFile,
// trust-gated) — plus the fail-closed project-trust matrix.
import {
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import {
  canonicalRepoKey,
  isProjectTrustedFailClosed,
} from "../_shared/project-trust.mjs";
import { updateSettingsFile } from "../_shared/settings-write.mjs";
// The gate's quote-aware shell segment scanner (top-level `;`, `&&`, `||`,
// `|` and newlines): the security layer walks prefix policies PER SEGMENT
// with the strictest-wins rule, so it can never disagree with the gate
// about which segments a compound command has (one implementation, both
// extensions — the import is direction-only: the gate never imports this
// extension, so there is no cycle).
import { scanBashSegments } from "../_shared/bash-segments.ts";
import { analyzeFindSegment } from "../_shared/find-exec.ts";
import { isPureTmpDeletion } from "../_shared/tmp-delete.ts";

// Strictest-wins ranking for the per-segment prefix walk (mirrors the
// gate's evaluateBashGated: deny blocks immediately, ask downgrades to a
// prompt, allow is neutral).
const PREFIX_POLICY_STRICTNESS: Record<SecurityPolicy, number> = {
  deny: 3,
  ask: 2,
  allow: 1,
};

type BlockResult = { block: true; reason: string };

/**
 * Comprehensive security hook:
 * - Blocks dangerous bash commands (rm -rf, sudo, chmod 777, etc.)
 * - Protects sensitive paths from writes (.env, node_modules, .git, keys)
 */
export default function (pi: ExtensionAPI) {
  const dangerousCommands = [
    { pattern: /\brm\s+(-[^\s]*[rR]|--recursive)/, desc: "recursive delete" },
    {
      pattern: /\bfind\s+[^;&|]*-\s*(?:delete|ok|exec(?:dir)?)\b/,
      desc: "find destructive (-delete/-ok/-exec)",
    },
    { pattern: /\bsudo\b/, desc: "sudo command" },
    { pattern: /\b(chmod|chown)\b.*777/, desc: "dangerous permissions" },
    { pattern: /\bmkfs\b/, desc: "filesystem format" },
    { pattern: /\bdd\b.*\bof=\/dev\//, desc: "raw device write" },
    { pattern: />\s*\/dev\/sd[a-z]/, desc: "raw device overwrite" },
    { pattern: /\bkill\s+-9\s+-1\b/, desc: "kill all processes" },
    {
      // GNU sed's `e` flag on a substitution executes the replacement text as
      // a shell command (sed 's/pat/repl/e' file) — a command-execution
      // vector that the permission-gate's `sed ` safe prefix would otherwise
      // auto-approve. The s command is s<delim>pat<delim>repl<delim>flags; the
      // backreference keeps the delimiter consistent (/, |, #, …). Two
      // constraints keep this from false-positiving on ordinary commands:
      // the delimiter must be a non-word char (a letter delimiter would let
      // `sed -n '1600,1720p' src/server/delta.rs` match, with `r` "delimiting"
      // inside the path), and the `e` must sit in the flag run directly after
      // the third delimiter, not anywhere later in the token (e.g. an `e` in
      // a filename glued to the closing quote). BSD sed (macOS default) has
      // no `e` flag, so there this is a conservative prompt for a harmless
      // command.
      pattern:
        /\bsed\b[^;&|`$<>]*\bs([^\w\s;&])[^\s;|]*\1[^\s;|]*\1[a-z]*e[a-z]*/,
      desc: "sed substitution with the 'e' flag (executes replacement as shell command)",
    },
    { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, desc: "fork bomb" },
    {
      pattern: /\bgit\s+clean\s+[^;&|]*-[^;&|]*[df]/,
      desc: "destructive git clean",
    },
    { pattern: /\bgit\s+reset\s+--hard\b/, desc: "destructive git reset" },
    { pattern: /\bgit\s+push\b[^;&|]*\s(?:--force|-f)\b/, desc: "force push" },
  ];

  const protectedPaths = [
    { pattern: /(^|\/)\.env($|\.(?!example$))/, desc: "environment file" },
    { pattern: /(^|\/)\.dev\.vars($|\.[^/]+$)/, desc: "dev vars file" },
    { pattern: /(^|\/)node_modules($|\/)/, desc: "node_modules" },
    { pattern: /(^|\/)\.git($|\/)/, desc: "git directory" },
    { pattern: /\.pem$|\.key$/, desc: "private key file" },
    {
      pattern: /(^|\/)id_rsa$|(^|\/)id_ed25519$|(^|\/)id_ecdsa$/,
      desc: "SSH key",
    },
    { pattern: /(^|\/)\.ssh($|\/)/, desc: ".ssh directory" },
    { pattern: /(^|\/)secrets?\.(json|ya?ml|toml)$/i, desc: "secrets file" },
    { pattern: /(^|\/)credentials/i, desc: "credentials file" },
  ];

  const softProtectedPaths = [
    { pattern: /package-lock\.json$/, desc: "package-lock.json" },
    { pattern: /yarn\.lock$/, desc: "yarn.lock" },
    { pattern: /pnpm-lock\.yaml$/, desc: "pnpm-lock.yaml" },
  ];

  const SHELL_SPACE_PLACEHOLDER = "\u0001";
  // Internal sentinel for a write whose target could not be resolved or
  // whose nesting was too deep to inspect. It must never be treated as a
  // safe, policy-less path.
  const UNRESOLVABLE_WRITE_TARGET = "\u0000";
  // Internal marker for an ln destination whose final symlink is replaced,
  // rather than followed, when the final policy pass canonicalizes it.
  const NO_FOLLOW_WRITE_TARGET = "\u0004";
  // A shell expansion has no statically known path. Keep a marker in the
  // lexer's approximation so write-target extraction fails closed instead
  // of canonicalizing a fictitious literal such as `x` or `$PWD`.
  const SHELL_DYNAMIC_PLACEHOLDER = "\u0002";
  // A quoted or escaped leading tilde is literal, not a home-directory
  // expansion. Keep that distinction until canonicalization.
  const SHELL_QUOTED_TILDE = "\u0003";

  type ShellWord = {
    value: string;
    present: boolean;
    plain: boolean;
    assignment: boolean;
  };
  type ShellToken =
    | { kind: "word"; word: ShellWord }
    | { kind: "control"; value: string }
    | {
        kind: "redirect";
        operator: string;
        target: string | null;
        heredoc?: {
          delimiter: string;
          stripTabs: boolean;
          quoted: boolean;
          body?: string;
        };
        processSubstitution?: { body: string; input: boolean };
      };

  const SHELL_WRAPPERS = new Set([
    "command",
    "builtin",
    "env",
    "exec",
    "nice",
    "nohup",
    "stdbuf",
    "sudo",
    "timeout",
  ]);
  const SHELL_KEYWORDS = new Set([
    "if",
    "then",
    "elif",
    "else",
    "fi",
    "while",
    "until",
    "do",
    "done",
    "case",
    "esac",
    "select",
    "for",
    "coproc",
  ]);
  const SHELL_NAMES = new Set(["sh", "bash", "zsh", "ksh"]);
  const shellBasename = (value: string): string =>
    value.slice(value.lastIndexOf("/") + 1);
  const shellQuoteWord = (value: string): string =>
    `'${value.replace(/'/g, `'"'"'`)}'`;

  const physicalShellCwd = (
    cwd: string,
    rawDirectory: string,
    oldDirectory?: string | null,
  ): string => {
    const resolved = resolveShellWritePath(cwd, rawDirectory, oldDirectory);
    const canonical = canonicalizePath(cwd, resolved);
    if (!statSync(canonical).isDirectory())
      throw new Error("shell working directory is not a directory");
    return canonical;
  };

  const userHome = (username: string): string => {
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
      // An unknown user is unresolved; the caller fails closed.
    }
    throw new Error(`unknown home directory for ~${username}`);
  };

  const resolveShellWritePath = (
    cwd: string,
    rawTarget: string,
    oldDirectory: string | null = process.env.OLDPWD ?? null,
  ): string => {
    const restored = rawTarget
      .split(SHELL_SPACE_PLACEHOLDER)
      .join(" ")
      .split(SHELL_QUOTED_TILDE)
      .join("~");
    const absoluteCwd = path.isAbsolute(cwd)
      ? cwd
      : `${process.cwd()}/${cwd || "."}`;
    const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(restored);
    const prefix = assignment?.[0] ?? "";
    const remainder = restored.slice(prefix.length);
    const rawRemainder = rawTarget.slice(prefix.length);
    if (rawRemainder.startsWith(SHELL_QUOTED_TILDE)) {
      // A quoted tilde names a literal directory below cwd. Preserve any
      // assignment-like prefix and every following `..` component.
      return `${absoluteCwd}/${restored}`;
    }
    const expandTilde = (value: string): string | null => {
      if (value === "~") return homedir();
      if (value.startsWith("~/")) return `${homedir()}/${value.slice(2)}`;
      if (value === "~+") return absoluteCwd;
      if (value.startsWith("~+/")) return `${absoluteCwd}/${value.slice(3)}`;
      if (value === "~-" || value.startsWith("~-/")) {
        const old = oldDirectory;
        if (!old) throw new Error("OLDPWD is not available");
        return value === "~-" ? old : `${old}/${value.slice(3)}`;
      }
      const namedUser = /^~([A-Za-z0-9_.-]+)(\/.*)?$/.exec(value);
      if (namedUser) {
        const home = userHome(namedUser[1]);
        return namedUser[2] ? `${home}${namedUser[2]}` : home;
      }
      return null;
    };
    const expanded = expandTilde(remainder);
    return expanded === null ? restored : `${prefix}${expanded}`;
  };

  const canonicalizeWriteTarget = (
    cwd: string,
    rawTarget: string,
  ): string | null => {
    try {
      return normalizePathPolicyKey(cwd, resolveShellWritePath(cwd, rawTarget));
    } catch {
      return null;
    }
  };

  // Delete needs the non-strict canonicalizer for one specific case: a
  // regular file followed by another component (notes.md/sub.md). The
  // shared policy-key normalizer rejects that shape, but the delete tracker
  // must still receive it and return its specific "Delete refused" result.
  // Dangling links and symlink loops still throw here and fail closed.
  const canonicalizeDeleteTarget = (
    cwd: string,
    rawTarget: string,
  ): string | null => {
    try {
      return canonicalizePath(cwd, resolveShellWritePath(cwd, rawTarget));
    } catch {
      return null;
    }
  };

  const isProtectedWriteTargetPath = (rawTarget: string): boolean => {
    const value = rawTarget
      .split(SHELL_SPACE_PLACEHOLDER)
      .join(" ")
      .split(SHELL_QUOTED_TILDE)
      .join("~");
    const segments = value.split("/");
    const basename = segments[segments.length - 1] ?? "";
    for (const segment of segments) {
      if (
        segment === ".git" ||
        segment === "node_modules" ||
        segment === ".ssh"
      )
        return true;
      if (
        segment === ".env" ||
        (segment.startsWith(".env.") && segment.length > 4) ||
        segment === ".dev.vars" ||
        (segment.startsWith(".dev.vars.") && segment.length > 10)
      )
        return true;
      if (segment.toLowerCase().startsWith("credentials")) return true;
    }
    return (
      /(?:^|\/)[^/]*\.(?:pem|key)$/.test(value) ||
      /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa)$/.test(value) ||
      /(?:^|\/)secrets?\.(?:json|ya?ml|toml)$/i.test(value) ||
      /(?:^|\/)secrets?\.(?:json|ya?ml|toml)$/i.test(basename)
    );
  };

  /**
   * Check both spellings of a shell write target.  The raw check is the
   * fail-safe fallback when a symlink cannot be resolved; the canonical
   * check catches aliases such as `link/config` where `link -> .git`.
   * `extractWriteTarget` is declared below, but function declarations are
   * hoisted and this helper is only called after extension initialization.
   */
  const isProtectedWriteTarget = (
    rawTarget: string,
    cwd?: string,
    canonicalize: (
      target: string,
      cwd: string,
    ) => string | null = extractWriteTarget,
  ): boolean => {
    if (isProtectedWriteTargetPath(rawTarget)) return true;
    if (!cwd) return false;
    const canonical = canonicalize(rawTarget, cwd);
    // A symlink loop (or another resolution failure) is not permission to
    // skip the check: retain a fail-closed write target for the caller.
    return canonical === null || isProtectedWriteTargetPath(canonical);
  };

  function scanProtectedWriteTargets(
    command: string,
    cwd: string,
    depth = 0,
    pathView?: PathPolicyView,
    oldDirectory: string | null = process.env.OLDPWD ?? null,
    virtualLinkMap?: Map<string, string | null>,
    sharedState?: {
      cwd: string;
      oldCwd: string | null;
      cwdUnresolved: boolean;
    },
    stopAtReturn = false,
    virtualLinkTextMap?: Map<string, string>,
    inheritedCwdUnresolved = false,
  ): string[] {
    const writes: string[] = [];
    let stopped = false;
    let activeCwd = sharedState?.cwd ?? cwd;
    let oldCwd: string | null = sharedState ? sharedState.oldCwd : oldDirectory;
    // A dynamic cd does not write anything by itself. Remember that its
    // destination is unknown, and fail closed only if a later write needs
    // path resolution.
    let cwdUnresolved = sharedState?.cwdUnresolved ?? inheritedCwdUnresolved;
    const virtualLinks = virtualLinkMap ?? new Map<string, string | null>();
    const virtualLinkText = virtualLinkTextMap ?? new Map<string, string>();
    if (depth > 16) {
      writes.push(UNRESOLVABLE_WRITE_TARGET);
      return writes;
    }
    const scanNested = (inner: string): void => {
      writes.push(
        ...scanProtectedWriteTargets(
          inner,
          activeCwd,
          depth + 1,
          pathView,
          oldCwd,
          virtualLinks,
          undefined,
          false,
          virtualLinkText,
          cwdUnresolved,
        ),
      );
    };
    // Nested scripts are scanned even when they contain dynamic words.
    // Placeholders fail closed only when they are actually write targets.
    const scanNestedScript = (inner: string): void => {
      scanNested(inner);
    };
    const scanNestedCurrentShell = (inner: string): void => {
      const state = { cwd: activeCwd, oldCwd, cwdUnresolved };
      writes.push(
        ...scanProtectedWriteTargets(
          inner,
          activeCwd,
          depth + 1,
          pathView,
          oldCwd,
          virtualLinks,
          state,
          true,
          virtualLinkText,
        ),
      );
      activeCwd = state.cwd;
      oldCwd = state.oldCwd;
      cwdUnresolved = state.cwdUnresolved;
    };
    const scanNestedCurrentShellScript = (inner: string): void => {
      scanNestedCurrentShell(inner);
    };
    const deferExpansion = (scan: () => void): void => {
      if (deferExpansions)
        deferredExpansions.push({
          tokenIndex: heredocExpansion
            ? Math.max(0, lexTokenCount - 1)
            : lexTokenCount,
          scan,
        });
      else scan();
    };
    const scanCommandSubstitution = (
      text: string,
      innerStart: number,
      innerEnd: number,
    ): void => {
      const inner = text.slice(innerStart, innerEnd);
      deferExpansion(() => scanNested(inner));
    };
    const scanBacktick = (inner: string): void => {
      deferExpansion(() => scanNested(inner));
      // Backticks escaped inside an old-style substitution still nest in
      // Bash. Scan that second interpretation as well.
      if (inner.includes("\\`"))
        deferExpansion(() => scanNested(inner.replace(/\\\`/g, "`")));
    };
    // Resolve a shell path component-by-component.  In addition to real
    // symlinks, the map contains links created by earlier ln -s commands in
    // this shell.  The map is shared with nested scans because ln creates a
    // filesystem link even when it runs in a pipeline or subshell.
    const canonicalizeShellPath = (
      rawTarget: string,
      targetCwd: string = activeCwd,
      targetOldCwd: string | null = oldCwd,
      links: Map<string, string | null> = virtualLinks,
      followFinal = true,
    ): string | null => {
      if (
        rawTarget.length === 0 ||
        rawTarget === UNRESOLVABLE_WRITE_TARGET ||
        rawTarget.includes(SHELL_DYNAMIC_PLACEHOLDER)
      )
        return null;
      try {
        const value = rawTarget.split(SHELL_SPACE_PLACEHOLDER).join(" ");
        const resolved = resolveShellWritePath(targetCwd, value, targetOldCwd);
        const base = path.isAbsolute(targetCwd)
          ? targetCwd
          : `${process.cwd()}${path.sep}${targetCwd || "."}`;
        const absolute = path.isAbsolute(resolved)
          ? resolved
          : `${base}${path.sep}${resolved}`;
        const initial = path.parse(absolute);
        const separator = path.sep === "\\" ? /[\\/]+/ : "/";
        const components = (pathname: string): string[] =>
          pathname
            .slice(path.parse(pathname).root.length)
            .split(separator)
            .filter((component) => component.length > 0);
        let root = initial.root;
        let current = root;
        let pending = components(absolute);
        let expansions = 0;
        while (pending.length > 0) {
          const component = pending.shift();
          if (!component || component === ".") continue;
          if (component === "..") {
            current = current === root ? root : path.dirname(current);
            continue;
          }
          const candidate = path.join(current, component);
          if (links.has(candidate)) {
            if (!followFinal && pending.length === 0) {
              current = candidate;
              continue;
            }
            expansions += 1;
            if (expansions > 40) return null;
            const target = links.get(candidate);
            if (!target) return null;
            const targetRoot = path.parse(target).root;
            root = targetRoot;
            current = targetRoot;
            pending = [...components(target), ...pending];
            continue;
          }
          let stats;
          try {
            stats = lstatSync(candidate);
          } catch (error) {
            const code = (error as { code?: string } | null)?.code;
            if (code === "ENOENT" || code === "ENOTDIR") {
              current = candidate;
              continue;
            }
            return null;
          }
          if (
            !stats.isSymbolicLink() ||
            (!followFinal && pending.length === 0)
          ) {
            current = candidate;
            continue;
          }
          expansions += 1;
          if (expansions > 40) return null;
          const target = readlinkSync(candidate);
          const targetRoot = path.parse(target).root;
          if (path.isAbsolute(target)) {
            root = targetRoot;
            current = targetRoot;
          }
          pending = [...components(target), ...pending];
        }
        return current;
      } catch {
        return null;
      }
    };
    const canonicalizeScanTarget = (
      rawTarget: string,
      targetCwd: string = activeCwd,
      targetOldCwd: string | null = oldCwd,
    ): string | null => {
      if (
        rawTarget.length === 0 ||
        rawTarget === UNRESOLVABLE_WRITE_TARGET ||
        rawTarget.includes(SHELL_DYNAMIC_PLACEHOLDER)
      )
        return null;
      const value = rawTarget.split(SHELL_SPACE_PLACEHOLDER).join(" ");
      const segments = value.split("/");
      if (segments[segments.length - 1] === ".env.example") {
        segments[segments.length - 1] = ".env";
        return canonicalizeShellPath(
          segments.join("/"),
          targetCwd,
          targetOldCwd,
        );
      }
      return canonicalizeShellPath(value, targetCwd, targetOldCwd);
    };
    // Store canonical absolute targets when each write is encountered.  The
    // final policy pass therefore cannot accidentally use the command's
    // original cwd after a sequence such as `cd elsewhere; ... > .env`.
    const recordWrite = (target: string, followFinal = true): void => {
      if (cwdUnresolved) {
        writes.push(UNRESOLVABLE_WRITE_TARGET);
        return;
      }
      const canonical = followFinal
        ? canonicalizeScanTarget(target)
        : canonicalizeShellPath(target, activeCwd, oldCwd, virtualLinks, false);
      writes.push(
        canonical
          ? followFinal
            ? canonical
            : `${NO_FOLLOW_WRITE_TARGET}${canonical}`
          : UNRESOLVABLE_WRITE_TARGET,
      );
    };
    const invalidateVirtualLink = (rawTarget: string): void => {
      const linkPath = canonicalizeShellPath(
        rawTarget,
        activeCwd,
        oldCwd,
        virtualLinks,
        false,
      );
      if (!linkPath) return;
      for (const key of [...virtualLinks.keys()])
        if (key === linkPath || key.startsWith(`${linkPath}${path.sep}`)) {
          virtualLinks.delete(key);
          virtualLinkText.delete(key);
        }
      virtualLinkText.delete(linkPath);
      virtualLinks.set(linkPath, null);
    };
    const shouldCheckWriteTarget = (
      target: string,
      followFinal = true,
    ): boolean => {
      if (cwdUnresolved) return true;
      const canonicalize = followFinal
        ? canonicalizeScanTarget
        : (rawTarget: string, targetCwd: string): string | null =>
            canonicalizeShellPath(
              rawTarget,
              targetCwd,
              oldCwd,
              virtualLinks,
              false,
            );
      if (isProtectedWriteTarget(target, activeCwd, canonicalize)) return true;
      if (!pathView) return false;
      const canonical = canonicalize(target, activeCwd);
      return canonical !== null && pathPolicyFor(canonical, pathView) !== null;
    };
    const space = (ch: string | undefined): boolean =>
      ch === " " || ch === "\t";
    const boundary = (ch: string | undefined): boolean =>
      ch === undefined || space(ch) || ch === "\n" || ";&|<>()".includes(ch);
    const singleEnd = (text: string, start: number): number => {
      if (start > 0 && text[start - 1] === "$")
        return ansiEnd(text, start - 1).end;
      const close = text.indexOf("'", start + 1);
      return close < 0 ? text.length : close + 1;
    };
    const backtickEnd = (text: string, start: number): number => {
      let i = start + 1;
      while (i < text.length) {
        if (text[i] === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (text[i] === "`") return i + 1;
        i++;
      }
      return text.length;
    };
    const parameterEnd = (text: string, start: number): number => {
      let level = 1,
        i = start + 2;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === "'") {
          i = singleEnd(text, i);
          continue;
        }
        if (ch === '"') {
          i = doubleEnd(text, i);
          continue;
        }
        if (ch === "`") {
          i = backtickEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          i = commandEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "{") {
          i = parameterEnd(text, i);
          continue;
        }
        if (ch === "{") level++;
        else if (ch === "}" && --level === 0) return i + 1;
        i++;
      }
      return text.length;
    };
    const parameterBody = (text: string, start: number, end: number): string =>
      end > start + 2 && text[end - 1] === "}"
        ? text.slice(start + 2, end - 1)
        : text.slice(start + 2, end);
    const doubleEnd = (text: string, start: number): number => {
      let i = start + 1;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === '"') return i + 1;
        if (ch === "`") {
          i = backtickEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          i = commandEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "{") {
          i = parameterEnd(text, i);
          continue;
        }
        i++;
      }
      return text.length;
    };
    const arithmeticEnd = (text: string, start: number): number => {
      let level = 2,
        i = start + 3;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === "'") {
          i = singleEnd(text, i);
          continue;
        }
        if (ch === '"') {
          i = doubleEnd(text, i);
          continue;
        }
        if (ch === "`") {
          i = backtickEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          i = commandEnd(text, i);
          continue;
        }
        if (ch === "(") level++;
        else if (ch === ")" && --level === 0) return i + 1;
        i++;
      }
      return text.length;
    };
    const commandEnd = (text: string, start: number): number => {
      if (text[start + 2] === "(") return arithmeticEnd(text, start);
      let level = 1,
        caseDepth = 0,
        casePattern = false,
        commandPosition = true,
        commandPrefix = false,
        prefixOption = false,
        prefixOptionArgument = false,
        i = start + 2;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === "'") {
          i = singleEnd(text, i);
          continue;
        }
        if (ch === '"') {
          i = doubleEnd(text, i);
          continue;
        }
        if (ch === "`") {
          i = backtickEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          i = commandEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "{") {
          i = parameterEnd(text, i);
          continue;
        }
        if (ch === ";" || ch === "\n") {
          if (ch === ";" && text[i + 1] === ";") i++;
          casePattern = false;
          commandPosition = true;
          i++;
          continue;
        }
        if (ch === "|" || ch === "&") {
          if (!casePattern) commandPosition = true;
          i++;
          continue;
        }
        if (ch === "(") {
          if (!(caseDepth > 0 && casePattern)) {
            level++;
            commandPosition = true;
          }
          i++;
          continue;
        }
        if (ch === ")") {
          if (caseDepth > 0 && casePattern) {
            casePattern = false;
            commandPosition = true;
          } else {
            level--;
            if (level === 0) return i + 1;
            commandPosition = true;
          }
          i++;
          continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
          let end = i + 1;
          while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
          const word = text.slice(i, end);
          if (commandPrefix && prefixOptionArgument) {
            prefixOptionArgument = false;
          } else if (commandPrefix && prefixOption) {
            prefixOption = false;
            if (word === "o" || word === "f") prefixOptionArgument = true;
          } else if (commandPosition && (word === "!" || word === "time")) {
            commandPrefix = true;
            prefixOption = false;
          } else if (commandPosition && word === "case") {
            caseDepth++;
            casePattern = false;
            commandPrefix = false;
          } else if (caseDepth > 0 && word === "in") casePattern = true;
          else if (caseDepth > 0 && word === "esac") {
            caseDepth--;
            casePattern = false;
          } else if (
            commandPosition &&
            (word === "then" ||
              word === "do" ||
              word === "else" ||
              word === "elif")
          )
            commandPosition = true;
          else {
            commandPosition = false;
            commandPrefix = false;
          }
          i = end;
          continue;
        }
        if (ch === "!" && commandPosition) {
          commandPrefix = true;
          prefixOption = false;
          i++;
          continue;
        }
        if (!/\s/.test(ch)) {
          if (commandPrefix && ch === "-") {
            if (text[i + 1] === "-") {
              commandPrefix = false;
              prefixOption = false;
              i++;
            } else prefixOption = true;
          } else if (!commandPrefix) commandPosition = false;
        }
        i++;
      }
      return text.length;
    };
    const groupEnd = (
      text: string,
      start: number,
      caseAware = false,
    ): number => {
      let level = 1,
        i = start + 1,
        caseHeader = false,
        casePattern = false;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === "'") {
          i = singleEnd(text, i);
          continue;
        }
        if (ch === '"') {
          i = doubleEnd(text, i);
          continue;
        }
        if (ch === "`") {
          i = backtickEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          i = commandEnd(text, i);
          continue;
        }
        if (ch === "$" && text[i + 1] === "{") {
          i = parameterEnd(text, i);
          continue;
        }
        if (caseAware && casePattern) {
          if (ch === "(" || ch === ")") {
            i++;
            continue;
          }
          if (ch === ";" && (text[i + 1] === ";" || text[i + 1] === "&")) {
            i += text[i + 1] === ";" && text[i + 2] === ";" ? 3 : 2;
            casePattern = false;
            continue;
          }
        }
        if (caseAware && /[A-Za-z_]/.test(ch)) {
          const keyword = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
          if (keyword) {
            if (keyword[0] === "case" && !caseHeader) caseHeader = true;
            else if (keyword[0] === "in" && caseHeader) casePattern = true;
            else if (keyword[0] === "esac") {
              caseHeader = false;
              casePattern = false;
            }
            i += keyword[0].length;
            continue;
          }
        }
        if (ch === "(") level++;
        else if (ch === ")" && --level === 0) return i + 1;
        i++;
      }
      return text.length;
    };
    const scanExpansionText = (text: string): void => {
      let i = 0;
      while (i < text.length) {
        if (text[i] === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (text[i] === "`") {
          const end = backtickEnd(text, i);
          scanBacktick(
            text.slice(
              i + 1,
              end > i + 1 && text[end - 1] === "`" ? end - 1 : end,
            ),
          );
          i = end;
          continue;
        }
        if (text[i] === "$" && text[i + 1] === "(") {
          const end = commandEnd(text, i);
          const arithmetic = text[i + 2] === "(";
          const innerStart = i + (arithmetic ? 3 : 2);
          const innerEnd =
            end > innerStart && text[end - 1] === ")"
              ? end - (arithmetic ? 2 : 1)
              : end;
          if (arithmetic) scanExpansionText(text.slice(innerStart, innerEnd));
          else scanCommandSubstitution(text, innerStart, innerEnd);
          i = end;
          continue;
        }
        if (text[i] === "$" && text[i + 1] === "{") {
          const end = parameterEnd(text, i);
          scanExpansionText(parameterBody(text, i, end));
          i = end;
          continue;
        }
        i++;
      }
    };
    const ansiEnd = (
      text: string,
      start: number,
    ): { value: string; end: number } => {
      let value = "",
        i = start + 2;
      const escapes: Record<string, string> = {
        a: "\x07",
        b: "\b",
        e: "\x1b",
        E: "\x1b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
        v: "\v",
        "\\": "\\",
        "'": "'",
        '"': '"',
        "`": "`",
      };
      while (i < text.length) {
        if (text[i] === "'") return { value, end: i + 1 };
        if (text[i] !== "\\") {
          value += text[i++];
          continue;
        }
        if (i + 1 >= text.length) {
          value += "\\";
          i++;
          continue;
        }
        const next = text[i + 1];
        if (next === "\n") i += 2;
        else if (next === "x") {
          let end = i + 2;
          while (
            end < text.length &&
            end < i + 4 &&
            /[0-9A-Fa-f]/.test(text[end])
          )
            end++;
          if (end > i + 2) {
            value += String.fromCharCode(
              Number.parseInt(text.slice(i + 2, end), 16),
            );
            i = end;
          } else {
            value += "x";
            i += 2;
          }
        } else if (next === "u" || next === "U") {
          const digits = next === "u" ? 4 : 8;
          let end = i + 2;
          while (
            end < text.length &&
            end < i + 2 + digits &&
            /[0-9A-Fa-f]/.test(text[end])
          )
            end++;
          const code =
            end > i + 2
              ? Number.parseInt(text.slice(i + 2, end), 16)
              : Number.NaN;
          if (Number.isFinite(code) && code <= 0x10ffff) {
            value += String.fromCodePoint(code);
            i = end;
          } else {
            value += next;
            i += 2;
          }
        } else if (next === "c") {
          if (i + 2 < text.length) {
            const control = text[i + 2];
            value += String.fromCharCode(
              control === "?" ? 0x7f : control.charCodeAt(0) & 0x1f,
            );
            i += 3;
          } else {
            value += "c";
            i += 2;
          }
        } else if (next >= "0" && next <= "7") {
          let end = i + 1;
          while (end < text.length && end < i + 4 && /[0-7]/.test(text[end]))
            end++;
          value += String.fromCharCode(
            Number.parseInt(text.slice(i + 1, end), 8),
          );
          i = end;
        } else {
          value += escapes[next] ?? next;
          i += 2;
        }
      }
      return { value, end: text.length };
    };
    const doubleWord = (
      text: string,
      start: number,
    ): { value: string; end: number } => {
      let value = "",
        i = start + 1;
      while (i < text.length) {
        const ch = text[i];
        if (ch === '"') return { value, end: i + 1 };
        if (ch === "\\") {
          if (i + 1 >= text.length) {
            value += "\\";
            i++;
            continue;
          }
          const next = text[i + 1];
          if (next === "\n") i += 2;
          else if ('$`\\"'.includes(next)) {
            value += next;
            i += 2;
          } else {
            value += "\\";
            i++;
          }
          continue;
        }
        if (ch === "`") {
          const end = backtickEnd(text, i);
          scanBacktick(
            text.slice(
              i + 1,
              end > i + 1 && text[end - 1] === "`" ? end - 1 : end,
            ),
          );
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          const end = commandEnd(text, i);
          const arithmetic = text[i + 2] === "(";
          const innerStart = i + (arithmetic ? 3 : 2);
          const innerEnd =
            end > innerStart && text[end - 1] === ")"
              ? end - (arithmetic ? 2 : 1)
              : end;
          if (arithmetic) scanExpansionText(text.slice(innerStart, innerEnd));
          else scanCommandSubstitution(text, innerStart, innerEnd);
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        if (ch === "$" && text[i + 1] === "{") {
          const end = parameterEnd(text, i);
          scanExpansionText(parameterBody(text, i, end));
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        if (ch === "$") {
          const next = text[i + 1];
          if (
            next === undefined ||
            (next !== "-" && next !== "!" && !/[A-Za-z0-9_#$@*?,]/.test(next))
          ) {
            value += ch;
            i++;
            continue;
          }
          let end = i + 1;
          if (/[A-Za-z0-9_]/.test(text[end] ?? "")) {
            end++;
            while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
          } else if (end < text.length) end++;
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        value += ch;
        i++;
      }
      return { value, end: text.length };
    };
    const word = (text: string, start: number): ShellWord & { end: number } => {
      let value = "",
        present = false,
        plain = true,
        quotedPrefix = false,
        i = start;
      while (i < text.length && !boundary(text[i])) {
        const ch = text[i];
        if (
          (ch === "@" ||
            ch === "?" ||
            ch === "*" ||
            ch === "+" ||
            ch === "!") &&
          text[i + 1] === "("
        ) {
          const end = groupEnd(text, i + 1);
          scanExpansionText(
            text.slice(
              i + 2,
              end > i + 2 && text[end - 1] === ")" ? end - 1 : end,
            ),
          );
          value += SHELL_DYNAMIC_PLACEHOLDER;
          present = true;
          plain = false;
          i = end;
          continue;
        }
        if (ch === "\\") {
          if (i + 1 < text.length && text[i + 1] === "\n") {
            i += 2;
            continue;
          }
          present = true;
          plain = false;
          if (i + 1 >= text.length) {
            value += "\\";
            i++;
          } else {
            value +=
              i === start && text[i + 1] === "~"
                ? SHELL_QUOTED_TILDE
                : text[i + 1];
            i += 2;
          }
          continue;
        }
        if (ch === "'") {
          present = true;
          plain = false;
          if (value.length === 0) quotedPrefix = true;
          const end = singleEnd(text, i);
          const quoted = text.slice(
            i + 1,
            end > i + 1 && text[end - 1] === "'" ? end - 1 : end,
          );
          value +=
            i === start && quoted.startsWith("~")
              ? `${SHELL_QUOTED_TILDE}${quoted.slice(1)}`
              : quoted;
          i = end;
          continue;
        }
        if (ch === '"') {
          present = true;
          plain = false;
          if (value.length === 0) quotedPrefix = true;
          const quoted = doubleWord(text, i);
          value +=
            i === start && quoted.value.startsWith("~")
              ? `${SHELL_QUOTED_TILDE}${quoted.value.slice(1)}`
              : quoted.value;
          i = quoted.end;
          continue;
        }
        if (ch === "`") {
          present = true;
          plain = false;
          const end = backtickEnd(text, i);
          scanBacktick(
            text.slice(
              i + 1,
              end > i + 1 && text[end - 1] === "`" ? end - 1 : end,
            ),
          );
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        if (ch === "$" && text[i + 1] === "'") {
          present = true;
          plain = false;
          if (value.length === 0) quotedPrefix = true;
          const quoted = ansiEnd(text, i);
          value +=
            i === start && quoted.value.startsWith("~")
              ? `${SHELL_QUOTED_TILDE}${quoted.value.slice(1)}`
              : quoted.value;
          i = quoted.end;
          continue;
        }
        if (ch === "$" && text[i + 1] === '"') {
          present = true;
          plain = false;
          if (value.length === 0) quotedPrefix = true;
          const quoted = doubleWord(text, i + 1);
          value +=
            i === start && quoted.value.startsWith("~")
              ? `${SHELL_QUOTED_TILDE}${quoted.value.slice(1)}`
              : quoted.value;
          i = quoted.end;
          continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
          present = true;
          plain = false;
          const end = commandEnd(text, i);
          const arithmetic = text[i + 2] === "(";
          const innerStart = i + (arithmetic ? 3 : 2);
          const innerEnd =
            end > innerStart && text[end - 1] === ")"
              ? end - (arithmetic ? 2 : 1)
              : end;
          if (arithmetic) scanExpansionText(text.slice(innerStart, innerEnd));
          else scanCommandSubstitution(text, innerStart, innerEnd);
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        if (ch === "$" && text[i + 1] === "{") {
          present = true;
          plain = false;
          const end = parameterEnd(text, i);
          scanExpansionText(parameterBody(text, i, end));
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        if (ch === "$") {
          present = true;
          plain = false;
          const next = text[i + 1];
          if (
            next === undefined ||
            (next !== "-" && next !== "!" && !/[A-Za-z0-9_#$@*?,]/.test(next))
          ) {
            value += ch;
            present = true;
            i++;
            continue;
          }
          let end = i + 1;
          if (/[A-Za-z0-9_]/.test(text[end] ?? "")) {
            end++;
            while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
          } else if (end < text.length) end++;
          value += SHELL_DYNAMIC_PLACEHOLDER;
          i = end;
          continue;
        }
        // `[` and `[[` are test commands, not glob expressions.  Require
        // the keyword separator so patterns such as `[[:alpha:]]` remain
        // dynamic globs.
        const bracketCommand =
          ch === "[" &&
          ((text[i + 1] === "[" && space(text[i + 2])) ||
            (text[i + 1] !== "[" && space(text[i + 1])));
        if (
          ch === "*" ||
          ch === "?" ||
          (ch === "[" && !bracketCommand && text.indexOf("]", i + 1) >= 0)
        ) {
          // Unquoted globs can expand to several write targets. Fail closed
          // rather than canonicalizing the literal metacharacter.
          value += SHELL_DYNAMIC_PLACEHOLDER;
          present = true;
          plain = false;
          i++;
          continue;
        }
        if (ch === "{") {
          let depth = 1,
            close = -1;
          for (let j = i + 1; j < text.length; j++) {
            if (text[j] === "{") depth++;
            else if (text[j] === "}" && --depth === 0) {
              close = j;
              break;
            }
          }
          const body = close < 0 ? "" : text.slice(i + 1, close);
          if (close > i && (body.includes(",") || body.includes(".."))) {
            value += SHELL_DYNAMIC_PLACEHOLDER;
            present = true;
            plain = false;
            i++;
            continue;
          }
        }
        value += ch;
        present = true;
        i++;
      }
      const rawWord = text.slice(start, i);
      const firstSlash = rawWord.indexOf("/");
      const tildePrefix =
        firstSlash < 0 ? rawWord : rawWord.slice(0, firstSlash);
      const quotedTilde = /['"\\]/.test(tildePrefix);
      if (value.startsWith("~") && (quotedPrefix || quotedTilde))
        value = `${SHELL_QUOTED_TILDE}${value.slice(1)}`;
      else if (/^[A-Za-z_][A-Za-z0-9_]*=~/.test(value)) {
        const equal = value.indexOf("=");
        if (quotedPrefix || quotedTilde)
          value = `${value.slice(0, equal + 1)}${SHELL_QUOTED_TILDE}${value.slice(equal + 2)}`;
      }
      return {
        value,
        present,
        plain,
        assignment: /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(text.slice(start, i)),
        end: i,
      };
    };
    const standaloneBrace = (text: string, at: number): boolean => {
      const ch = text[at];
      if (ch !== "{" && ch !== "}") return false;
      const before = at === 0 ? undefined : text[at - 1];
      const beforeBoundary =
        at === 0 ||
        space(before) ||
        before === "\n" ||
        ";&|()".includes(before ?? "");
      return beforeBoundary && boundary(text[at + 1]);
    };
    const redirect = (
      text: string,
      start: number,
      fdLength = 0,
    ): { token: ShellToken; end: number } => {
      let i = start + fdLength;
      const first = text[i];
      if ((first === "<" || first === ">") && text[i + 1] === "(") {
        const end = groupEnd(text, i + 1, true);
        const body = text.slice(
          i + 2,
          end > i + 2 && text[end - 1] === ")" ? end - 1 : end,
        );
        return {
          token: {
            kind: "redirect",
            operator: first,
            target: null,
            processSubstitution: { body, input: first === "<" },
          },
          end,
        };
      }
      let operator = first;
      if (first === ">") {
        if (text[i + 1] === ">") operator = ">>";
        else if (text[i + 1] === "|") operator = ">|";
        else if (text[i + 1] === "&") operator = ">&";
        else if (text[i + 1] === "<") operator = "<>";
      } else if (first === "<") {
        if (text[i + 1] === "<" && text[i + 2] === "<") operator = "<<<";
        else if (text[i + 1] === "<") {
          operator = "<<";
          if (text[i + 2] === "-") operator = "<<-";
        } else if (text[i + 1] === "&") operator = "<&";
        else if (text[i + 1] === ">") operator = "<>";
      } else if (first === "&" && text[i + 1] === ">")
        operator = text[i + 2] === ">" ? "&>>" : "&>";
      i += operator.length;
      let targetStart = i;
      while (targetStart < text.length && space(text[targetStart]))
        targetStart++;
      let target: string | null = null,
        end = targetStart;
      let targetWord: ShellWord | null = null;
      if (
        targetStart < text.length &&
        !boundary(text[targetStart]) &&
        text[targetStart] !== "#"
      ) {
        const word = readWordForRedirect(text, targetStart);
        if (word.present) {
          target = word.value;
          targetWord = word;
          end = word.end;
        } else end = word.end;
      }
      const token: ShellToken = { kind: "redirect", operator, target };
      if (targetWord && (operator === "<<" || operator === "<<-")) {
        token.heredoc = {
          delimiter: targetWord.value
            .split(SHELL_SPACE_PLACEHOLDER)
            .join(" ")
            .split(SHELL_QUOTED_TILDE)
            .join("~"),
          stripTabs: operator === "<<-",

          quoted: !targetWord.plain,
        };
      }
      return { token, end };
    };
    // Kept as a separate alias so redirect targets use exactly the same quote
    // removal as ordinary words.
    const readWordForRedirect = word;
    const scanHeredocExpansions = (text: string): void =>
      scanExpansionText(text);
    const skipHeredocBodies = (
      text: string,
      start: number,
      pending: Array<{
        delimiter: string;
        stripTabs: boolean;
        quoted: boolean;
        body?: string;
      }>,
    ): number => {
      let i = start;
      for (const item of pending) {
        const bodyStart = i;
        if (item.delimiter.includes(SHELL_DYNAMIC_PLACEHOLDER)) {
          // The delimiter word is not expanded by Bash, so its dynamic
          // approximation cannot be matched to the actual terminator. Scan
          // the remaining text instead of skipping body and later commands.
          writes.push(UNRESOLVABLE_WRITE_TARGET);
          heredocExpansion = true;
          deferExpansion(() => scanNested(text.slice(bodyStart)));
          heredocExpansion = false;
          return text.length;
        }
        let lineStart = i,
          delimiterStart = -1,
          next = text.length;
        while (lineStart <= text.length) {
          const newline = text.indexOf("\n", lineStart);
          const lineEnd = newline < 0 ? text.length : newline;
          let line = text.slice(lineStart, lineEnd);
          if (item.stripTabs) line = line.replace(/^\t+/, "");
          const matches =
            line === item.delimiter ||
            (!item.delimiter.endsWith("\r") &&
              line.endsWith("\r") &&
              line.slice(0, -1) === item.delimiter);
          if (matches) {
            delimiterStart = lineStart;
            next = newline < 0 ? text.length : newline + 1;
            break;
          }
          if (newline < 0) break;
          lineStart = newline + 1;
        }
        item.body = text.slice(
          bodyStart,
          delimiterStart < 0 ? text.length : delimiterStart,
        );
        if (!item.quoted) {
          heredocExpansion = true;
          scanHeredocExpansions(
            text.slice(
              bodyStart,
              delimiterStart < 0 ? text.length : delimiterStart,
            ),
          );
          heredocExpansion = false;
        }
        i = next;
        if (i >= text.length) break;
      }
      return i;
    };
    const lex = (text: string): ShellToken[] => {
      const tokens: ShellToken[] = [];
      const pushToken = (token: ShellToken): void => {
        tokens.push(token);
        lexTokenCount = tokens.length;
      };
      const pending: Array<{
        delimiter: string;
        stripTabs: boolean;
        quoted: boolean;
        body?: string;
      }> = [];
      let i = 0;
      while (i < text.length) {
        const ch = text[i];
        if (space(ch)) {
          i++;
          continue;
        }
        if (ch === "\n") {
          pushToken({ kind: "control", value: "\n" });
          i++;
          if (pending.length > 0) {
            i = skipHeredocBodies(text, i, pending);
            pending.length = 0;
          }
          continue;
        }
        if (ch === "#") {
          while (i < text.length && text[i] !== "\n") i++;
          continue;
        }
        const fd = /^\d+(?=[<>])/.exec(text.slice(i));
        if (fd) {
          const item = redirect(text, i, fd[0].length);
          pushToken(item.token);
          if (item.token.kind === "redirect" && item.token.heredoc)
            pending.push(item.token.heredoc);
          i = item.end;
          continue;
        }
        if (ch === "<" || ch === ">" || (ch === "&" && text[i + 1] === ">")) {
          const item = redirect(text, i);
          pushToken(item.token);
          if (item.token.kind === "redirect" && item.token.heredoc)
            pending.push(item.token.heredoc);
          i = item.end;
          continue;
        }
        if (ch === ";") {
          let op = ";";
          if (text[i + 1] === ";") op = ";;";
          else if (text[i + 1] === "&") op = ";&";
          if (op === ";;" && text[i + 2] === ";") op = ";;&";
          pushToken({ kind: "control", value: op });
          i += op.length;
          continue;
        }
        if (ch === "&") {
          const op = text[i + 1] === "&" ? "&&" : "&";
          pushToken({ kind: "control", value: op });
          i += op.length;
          continue;
        }
        if (ch === "|") {
          const op =
            text[i + 1] === "|" ? "||" : text[i + 1] === "&" ? "|&" : "|";
          pushToken({ kind: "control", value: op });
          i += op.length;
          continue;
        }
        const previousToken = tokens[tokens.length - 1];
        const followsFor =
          previousToken?.kind === "word" && previousToken.word.value === "for";
        if (ch === "(" && text[i + 1] === "(" && !followsFor) {
          const end = arithmeticEnd(text, i - 1);
          if (end >= i + 4 && text[end - 2] === ")" && text[end - 1] === ")") {
            // Bash arithmetic commands are a single command form, not two
            // nested subshells. Preserve an unknown status for conditionals
            // and scan any command substitutions in the expression.
            scanExpansionText(text.slice(i + 2, end - 2));
            pushToken({
              kind: "word",
              word: {
                value: "__arithmetic__",
                present: true,
                plain: true,
                assignment: false,
              },
            });
            i = end;
            continue;
          }
        }
        const arrayAssignment =
          /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=\(/.exec(text.slice(i));
        if (arrayAssignment) {
          const open = i + arrayAssignment[0].length - 1;
          const end = groupEnd(text, open);
          if (end <= open + 1 || text[end - 1] !== ")") {
            writes.push(UNRESOLVABLE_WRITE_TARGET);
          } else {
            // Array values are data, not a subshell or a command name. Use
            // the normal word scanner for their expansions so single-quoted
            // substitutions stay inert, but discard the resulting words.
            const body = text.slice(open + 1, end - 1);
            let arrayIndex = 0;
            while (arrayIndex < body.length) {
              if (space(body[arrayIndex]) || body[arrayIndex] === "\n") {
                arrayIndex++;
                continue;
              }
              const item = word(body, arrayIndex);
              arrayIndex = item.end > arrayIndex ? item.end : arrayIndex + 1;
            }
          }
          i = end;
          continue;
        }
        if (ch === "(" || ch === ")") {
          pushToken({ kind: "control", value: ch });
          i++;
          continue;
        }
        if (standaloneBrace(text, i)) {
          pushToken({ kind: "control", value: ch });
          i++;
          continue;
        }
        const item = word(text, i);
        if (item.present) pushToken({ kind: "word", word: item });
        i = item.end;
      }
      return tokens;
    };
    const cpMvTargets = (args: string[]): string[] => {
      const dotSource = (source: string): boolean => {
        const normalized = source.replace(/\/+$/, "");
        return (
          normalized === "." ||
          normalized === ".." ||
          /(?:^|\/)\.\.?$/.test(normalized)
        );
      };
      const appendBasename = (directory: string, source: string): string => {
        const basename = path.basename(source);
        // Copying `.` or `..` can write a directory tree rather than one
        // statically named file. Do not turn that into a safe-looking path.
        if (basename === "." || basename === ".." || dotSource(source))
          return UNRESOLVABLE_WRITE_TARGET;
        if (directory.length === 0) return basename;
        return directory.endsWith("/")
          ? `${directory}${basename}`
          : `${directory}/${basename}`;
      };
      const appendParents = (directory: string, source: string): string => {
        if (dotSource(source)) return UNRESOLVABLE_WRITE_TARGET;
        return `${directory}/${source.replace(/^\/+/, "")}`;
      };
      const isDirectoryDestination = (target: string): boolean => {
        try {
          const link = canonicalizeShellPath(
            target,
            activeCwd,
            oldCwd,
            virtualLinks,
            false,
          );
          if (link && virtualLinks.get(link) === null) return false;
          const canonical = canonicalizeShellPath(target);
          const resolved =
            canonical ?? resolveShellWritePath(activeCwd, target, oldCwd);
          const absolute = path.isAbsolute(resolved)
            ? resolved
            : `${activeCwd}/${resolved}`;
          return statSync(absolute).isDirectory();
        } catch {
          return false;
        }
      };
      const operands: string[] = [],
        directories: string[] = [];
      const dynamic = (value: string): boolean =>
        value.includes(SHELL_DYNAMIC_PLACEHOLDER);
      let options = true,
        malformed = false,
        parents = false,
        exchange = false,
        noTargetDirectory = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (options && arg.startsWith("-") && dynamic(arg))
          return [UNRESOLVABLE_WRITE_TARGET];
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (options && arg.startsWith("--")) {
          const equal = arg.indexOf("=");
          const option = equal < 0 ? arg : arg.slice(0, equal);
          if (option.length >= "--par".length && "--parents".startsWith(option))
            parents = true;
          if (
            option.length >= "--exch".length &&
            "--exchange".startsWith(option)
          )
            exchange = true;
          if (
            option.length >= "--no-t".length &&
            "--no-target-directory".startsWith(option)
          )
            noTargetDirectory = true;
          // GNU cp/mv accept unambiguous long-option abbreviations such as
          // --target-d. Do not silently discard the destination in that form.
          if (
            option.length >= "--t".length &&
            "--target-directory".startsWith(option)
          ) {
            let value: string | undefined;
            if (equal >= 0) value = arg.slice(equal + 1);
            else if (i + 1 < args.length) value = args[++i];
            if (value === undefined || value.length === 0) malformed = true;
            else directories.push(value);
            continue;
          }
          if (option.length >= "--su".length && "--suffix".startsWith(option)) {
            if (equal < 0) {
              if (i + 1 < args.length) i++;
              else malformed = true;
            }
            continue;
          }
          if (
            option.length >= "--spar".length &&
            "--sparse".startsWith(option)
          ) {
            if (equal < 0) {
              if (i + 1 < args.length) i++;
              else malformed = true;
            }
            continue;
          }
          if (arg.startsWith("-") && arg !== "-") continue;
          operands.push(arg);
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") {
          // Short options may be clustered (-at .git, -rt.git). -t consumes
          // the rest of its cluster or the following operand.
          for (let j = 1; j < arg.length; j++) {
            const option = arg[j];
            if (option === "T") noTargetDirectory = true;
            if (option === "t") {
              const attached = arg.slice(j + 1);
              if (attached) directories.push(attached);
              else if (i + 1 < args.length) directories.push(args[++i]);
              else malformed = true;
              break;
            }
            if (option === "S") {
              if (j === arg.length - 1) {
                if (i + 1 < args.length) i++;
                else malformed = true;
              }
              break;
            }
          }
          continue;
        }
        operands.push(arg);
      }
      if (malformed) return [UNRESOLVABLE_WRITE_TARGET];
      if (exchange) {
        if (operands.some(dynamic)) return [UNRESOLVABLE_WRITE_TARGET];
        return operands;
      }
      if (directories.length > 0) {
        if (directories.some(dynamic) || operands.some(dynamic))
          return [UNRESOLVABLE_WRITE_TARGET];
        if (operands.length === 0) return directories;
        // With -t, every source is written below the destination
        // directory. Preserve the directory's raw `..` components when
        // appending the source basename; path.join() would collapse them
        // before symlink canonicalization.
        return directories.flatMap((directory) =>
          operands.map((source) =>
            parents
              ? appendParents(directory, source)
              : appendBasename(directory, source),
          ),
        );
      }
      const destination = operands[operands.length - 1];
      if (destination === undefined) return [];
      if (dynamic(destination)) return [UNRESOLVABLE_WRITE_TARGET];
      const sources = operands.slice(0, -1);
      if (
        !noTargetDirectory &&
        sources.length > 0 &&
        isDirectoryDestination(destination)
      ) {
        if (sources.some(dynamic)) return [UNRESOLVABLE_WRITE_TARGET];
        return sources.map((source) =>
          parents
            ? appendParents(destination, source)
            : appendBasename(destination, source),
        );
      }
      // A dynamic non-final operand may be an option cluster (for example
      // ${OPTS} expanding to -t link). Absolute/relative source paths remain
      // reads when the destination is a plain file.
      const dynamicOptionOperand = (source: string): boolean => {
        const at = source.indexOf(SHELL_DYNAMIC_PLACEHOLDER);
        if (at < 0) return false;
        const suffix = source
          .slice(at + SHELL_DYNAMIC_PLACEHOLDER.length)
          .replace(/^\/+/, "");
        return !suffix.includes("/");
      };
      if (sources.some(dynamicOptionOperand))
        return [UNRESOLVABLE_WRITE_TARGET];
      return [destination];
    };
    const mvLinkPairs = (
      args: string[],
    ): Array<{ source: string; destination: string }> => {
      const operands: string[] = [];
      let options = true,
        noTargetDirectory = false,
        targetDirectory: string | null = null;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.includes(SHELL_DYNAMIC_PLACEHOLDER)) return [];
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (options && arg.startsWith("--")) {
          const equal = arg.indexOf("=");
          const option = equal < 0 ? arg : arg.slice(0, equal);
          if (option === "--no-target-directory") noTargetDirectory = true;
          if (
            option === "--target-directory" ||
            (option.length >= "--t".length &&
              "--target-directory".startsWith(option))
          ) {
            const value = equal >= 0 ? arg.slice(equal + 1) : args[++i];
            if (!value) return [];
            targetDirectory = value;
          } else if (
            equal < 0 &&
            (option === "--suffix" || option === "--sparse")
          )
            i++;
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") {
          for (let j = 1; j < arg.length; j++) {
            if (arg[j] === "T") noTargetDirectory = true;
            if (arg[j] === "t") {
              const attached = arg.slice(j + 1);
              targetDirectory = attached || args[++i] || null;
              if (!targetDirectory) return [];
              break;
            }
            if (arg[j] === "S" && j === arg.length - 1) i++;
          }
          continue;
        }
        operands.push(arg);
      }
      const appendBasename = (directory: string, source: string): string =>
        directory.endsWith("/")
          ? `${directory}${path.basename(source)}`
          : `${directory}/${path.basename(source)}`;
      const destinationIsDirectory = (destination: string): boolean => {
        const link = canonicalizeShellPath(
          destination,
          activeCwd,
          oldCwd,
          virtualLinks,
          false,
        );
        if (link && virtualLinks.get(link) === null) return false;
        try {
          const canonical = canonicalizeShellPath(destination);
          return statSync(canonical ?? destination).isDirectory();
        } catch {
          return false;
        }
      };
      if (targetDirectory !== null)
        return operands.map((source) => ({
          source,
          destination: appendBasename(targetDirectory, source),
        }));
      if (operands.length < 2) return [];
      const destination = operands[operands.length - 1];
      const sources = operands.slice(0, -1);
      if (!noTargetDirectory && destinationIsDirectory(destination))
        return sources.map((source) => ({
          source,
          destination: appendBasename(destination, source),
        }));
      return sources.length === 1 ? [{ source: sources[0], destination }] : [];
    };
    const moveVirtualLink = (source: string, destination: string): void => {
      const sourceLink = canonicalizeShellPath(
        source,
        activeCwd,
        oldCwd,
        virtualLinks,
        false,
      );
      const destinationLink = canonicalizeShellPath(
        destination,
        activeCwd,
        oldCwd,
        virtualLinks,
        false,
      );
      if (!sourceLink || !destinationLink || sourceLink === destinationLink)
        return;
      let sourceIsLink = virtualLinks.has(sourceLink);
      if (!sourceIsLink) {
        try {
          sourceIsLink = lstatSync(sourceLink).isSymbolicLink();
        } catch {
          sourceIsLink = false;
        }
      }
      let sourceTarget = virtualLinks.has(sourceLink)
        ? virtualLinks.get(sourceLink)
        : sourceIsLink
          ? canonicalizeShellPath(source)
          : null;
      let sourceLinkText = virtualLinkText.get(sourceLink) ?? null;
      if (!sourceLinkText && sourceIsLink && !virtualLinks.has(sourceLink)) {
        try {
          sourceLinkText = readlinkSync(sourceLink);
        } catch {
          sourceLinkText = null;
        }
      }
      if (sourceIsLink && sourceLinkText) {
        const rebased = canonicalizeShellPath(
          sourceLinkText,
          path.dirname(destinationLink),
          oldCwd,
          virtualLinks,
        );
        if (rebased) sourceTarget = rebased;
      }
      const sourcePrefix = `${sourceLink}${path.sep}`;
      const destinationPrefix = `${destinationLink}${path.sep}`;
      const movedChildren = [...virtualLinks.entries()]
        .filter(([key]) => key.startsWith(sourcePrefix))
        .map(([key, target]) => {
          const destinationKey = `${destinationPrefix}${key.slice(sourcePrefix.length)}`;
          const text = virtualLinkText.get(key);
          let movedTarget = target;
          if (text) {
            const rebased = canonicalizeShellPath(
              text,
              path.dirname(destinationKey),
              oldCwd,
              virtualLinks,
            );
            if (rebased) movedTarget = rebased;
          }
          return { key: destinationKey, target: movedTarget, text };
        });
      for (const key of [...virtualLinks.keys()]) {
        if (
          key === destinationLink ||
          key.startsWith(destinationPrefix) ||
          key === sourceLink ||
          key.startsWith(sourcePrefix)
        ) {
          virtualLinks.delete(key);
          virtualLinkText.delete(key);
        }
      }
      if (sourceIsLink) {
        virtualLinks.set(destinationLink, sourceTarget ?? null);
        if (sourceLinkText)
          virtualLinkText.set(destinationLink, sourceLinkText);
        else virtualLinkText.delete(destinationLink);
      } else {
        virtualLinks.set(destinationLink, null);
        virtualLinkText.delete(destinationLink);
      }
      for (const { key, target, text } of movedChildren) {
        virtualLinks.set(key, target);
        if (text) virtualLinkText.set(key, text);
      }
      virtualLinks.set(sourceLink, null);
      virtualLinkText.delete(sourceLink);
    };
    const rmLinkOperands = (args: string[]): string[] => {
      const operands: string[] = [];
      let options = true;
      for (const arg of args) {
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") continue;
        operands.push(arg);
      }
      return operands;
    };
    const teeTargets = (args: string[]): string[] => {
      const targets: string[] = [];
      let options = true;
      for (const arg of args) {
        if (options && arg === "--") {
          options = false;
          continue;
        }
        // GNU tee's bare --output-error takes no operand.  It controls
        // error handling; the following word is still an output filename.
        if (options && arg === "--output-error") continue;
        if (options && arg.startsWith("--output-error=")) continue;
        if (options && arg.startsWith("-") && arg !== "-") continue;
        targets.push(arg);
      }
      return targets;
    };
    // Return the symlink destinations created by ln -s.  Null means that
    // the command is malformed or contains a dynamic operand; callers then
    // fail closed rather than guessing which later writes use the link.
    const lnSymlinkTargets = (
      args: string[],
    ): Array<{ link: string; target: string }> | null => {
      let options = true,
        symbolic = false,
        noDereference = false,
        noTargetDirectory = false,
        force = false;
      let targetDirectory: string | null = null;
      const operands: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.includes(SHELL_DYNAMIC_PLACEHOLDER)) return null;
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (options && arg.startsWith("--")) {
          if (arg === "--symbolic" || arg === "--symbolic-link")
            symbolic = true;
          if (arg === "--no-dereference") noDereference = true;
          if (arg === "--no-target-directory") noTargetDirectory = true;
          if (arg === "--force") force = true;
          if (arg === "--target-directory") {
            const value = args[++i];
            if (
              value === undefined ||
              value.includes(SHELL_DYNAMIC_PLACEHOLDER)
            )
              return null;
            targetDirectory = value;
          } else if (arg.startsWith("--target-directory=")) {
            targetDirectory = arg.slice(arg.indexOf("=") + 1);
            if (targetDirectory.length === 0) return null;
          }
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") {
          for (let j = 1; j < arg.length; j++) {
            if (arg[j] === "s") symbolic = true;
            if (arg[j] === "n") noDereference = true;
            if (arg[j] === "f") force = true;
            if (arg[j] === "T") noTargetDirectory = true;
            if (arg[j] === "t") {
              const attached = arg.slice(j + 1);
              if (attached.length > 0) targetDirectory = attached;
              else {
                const value = args[++i];
                if (
                  value === undefined ||
                  value.includes(SHELL_DYNAMIC_PLACEHOLDER)
                )
                  return null;
                targetDirectory = value;
              }
              break;
            }
          }
          continue;
        }
        operands.push(arg);
      }
      if (!symbolic) return [];
      if (targetDirectory !== null && targetDirectory.length === 0) return null;
      let sources: string[];
      let destination: string;
      if (targetDirectory !== null) {
        sources = operands;
        destination = targetDirectory;
      } else {
        if (operands.length < 2) return null;
        destination = operands[operands.length - 1];
        sources = operands.slice(0, -1);
      }
      if (sources.length === 0) return null;
      const destinationInfo = (rawDestination: string) => {
        const linkPath = canonicalizeShellPath(
          rawDestination,
          activeCwd,
          oldCwd,
          virtualLinks,
          false,
        );
        if (!linkPath) return null;
        let exists = false,
          isLink = false,
          isDirectory = false;
        if (virtualLinks.has(linkPath)) {
          const target = virtualLinks.get(linkPath);
          exists = target !== null && target !== undefined;
          isLink = exists;
          if (target) {
            try {
              isDirectory = statSync(target).isDirectory();
            } catch {
              isDirectory = false;
            }
          }
        } else {
          try {
            const stat = lstatSync(linkPath);
            exists = true;
            isLink = stat.isSymbolicLink();
            if (isLink) {
              try {
                isDirectory = statSync(linkPath).isDirectory();
              } catch {
                isDirectory = false;
              }
            } else isDirectory = stat.isDirectory();
          } catch {
            // A missing destination is a valid ln target.
          }
        }
        return { linkPath, exists, isLink, isDirectory };
      };
      let directory = targetDirectory !== null;
      if (!directory) {
        const info = destinationInfo(destination);
        if (!info) return null;
        directory =
          info.isDirectory &&
          !noTargetDirectory &&
          (!info.isLink || !noDereference);
        if (!directory && info.exists && !force) return [];
        if (noTargetDirectory && info.isDirectory && !info.isLink) return [];
      }
      const appendBasename = (source: string): string | null => {
        const basename = path.basename(source);
        if (!basename || basename === "." || basename === "..") return null;
        return destination.endsWith("/")
          ? `${destination}${basename}`
          : `${destination}/${basename}`;
      };
      if (directory) {
        const links: Array<{ link: string; target: string }> = [];
        for (const source of sources) {
          const link = appendBasename(source);
          if (link === null) return null;
          const info = destinationInfo(link);
          if (!info) return null;
          if (info.exists && !force) continue;
          links.push({ link, target: source });
        }
        return links;
      }
      if (sources.length !== 1) return null;
      return [{ link: destination, target: sources[0] }];
    };
    const decodeShellEscapes = (value: string): string =>
      ansiEnd(`$'${value.replace(/'/g, "\\'")}'`, 0).value;
    const sedInPlaceTargets = (args: string[]): string[] => {
      const files: string[] = [];
      let options = true,
        inPlace = false,
        scriptSeen = false,
        malformed = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (
          options &&
          (arg === "-i" ||
            (arg.startsWith("-i") && !arg.startsWith("--")) ||
            arg === "--in-place" ||
            arg.startsWith("--in-place="))
        ) {
          inPlace = true;
          continue;
        }
        if (
          options &&
          (arg === "-e" ||
            arg === "--expression" ||
            arg === "-f" ||
            arg === "--file")
        ) {
          scriptSeen = true;
          if (i + 1 < args.length) i++;
          else malformed = true;
          continue;
        }
        if (
          options &&
          (arg.startsWith("--expression=") ||
            arg.startsWith("--file=") ||
            (arg.startsWith("-e") && arg.length > 2) ||
            (arg.startsWith("-f") && arg.length > 2))
        ) {
          scriptSeen = true;
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") continue;
        if (!scriptSeen) scriptSeen = true;
        else files.push(arg);
      }
      if (!inPlace) return [];
      if (
        malformed ||
        args.some((arg) => arg.includes(SHELL_DYNAMIC_PLACEHOLDER))
      )
        return [UNRESOLVABLE_WRITE_TARGET];
      return files;
    };
    const sedPrograms = (args: string[]): string[] => {
      const programs: string[] = [];
      let options = true,
        scriptSeen = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (
          options &&
          (arg === "-e" ||
            arg === "--expression" ||
            arg === "-f" ||
            arg === "--file")
        ) {
          const value = args[++i];
          if (value === undefined) continue;
          scriptSeen = true;
          if (arg === "-f" || arg === "--file") {
            try {
              const file = resolveShellWritePath(activeCwd, value, oldCwd);
              programs.push(
                readFileSync(
                  path.isAbsolute(file) ? file : path.resolve(activeCwd, file),
                  "utf8",
                ),
              );
            } catch {
              programs.push(SHELL_DYNAMIC_PLACEHOLDER);
            }
          } else programs.push(value);
          continue;
        }
        if (
          options &&
          (arg.startsWith("--expression=") || arg.startsWith("--file="))
        ) {
          const value = arg.slice(arg.indexOf("=") + 1);
          scriptSeen = true;
          programs.push(value);
          continue;
        }
        if (
          options &&
          (arg.startsWith("-e") || arg.startsWith("-f")) &&
          arg.length > 2
        ) {
          scriptSeen = true;
          programs.push(arg.slice(2));
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") continue;
        if (!scriptSeen) {
          scriptSeen = true;
          programs.push(arg);
        }
      }
      return programs;
    };
    const sedExecutionScripts = (program: string): string[] => {
      const scripts: string[] = [];
      for (const match of program.matchAll(/(?:^|[^A-Za-z_])e\s+([^;\n]+)/g))
        scripts.push(match[1].trim());
      for (let i = 0; i < program.length; i++) {
        if (program[i] !== "s") continue;
        const delimiter = program[i + 1];
        if (!delimiter || /[\w\s;&]/.test(delimiter)) continue;
        const fieldEnd = (start: number): number => {
          for (let j = start; j < program.length; j++) {
            if (program[j] === "\\") {
              j++;
              continue;
            }
            if (program[j] === delimiter) return j;
          }
          return -1;
        };
        const second = fieldEnd(i + 2);
        if (second < 0) continue;
        const third = fieldEnd(second + 1);
        if (third < 0) continue;
        const flags = /^[a-z]*/.exec(program.slice(third + 1))?.[0] ?? "";
        if (flags.includes("e")) {
          const replacement = program
            .slice(second + 1, third)
            .split(`\\${delimiter}`)
            .join(delimiter);
          scripts.push(decodeShellEscapes(replacement));
        }
        i = third;
      }
      return scripts;
    };
    const sedOutputTargets = (program: string): string[] => {
      const targets: string[] = [];
      for (const match of program.matchAll(/([wW])\s+([^;\n]+)/g)) {
        const previous = program[match.index! - 1];
        if (previous && /[A-Za-z_]/.test(previous)) continue;
        const target = match[2].trim();
        if (target) targets.push(target);
      }
      return targets;
    };
    const ddTargets = (args: string[]): string[] => {
      if (args.some((arg) => arg.includes(SHELL_DYNAMIC_PLACEHOLDER)))
        return [UNRESOLVABLE_WRITE_TARGET];
      return args
        .filter((arg) => arg.startsWith("of="))
        .map((arg) => arg.slice(3));
    };
    const awkPrograms = (args: string[]): string[] => {
      const programs: string[] = [];
      let options = true,
        scriptSeen = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (options && (arg === "-f" || arg === "--file")) {
          const file = args[++i];
          if (file !== undefined) programs.push(readShellScript(file));
          scriptSeen = true;
          continue;
        }
        if (options && arg.startsWith("--file=")) {
          programs.push(readShellScript(arg.slice(arg.indexOf("=") + 1)));
          scriptSeen = true;
          continue;
        }
        if (options && arg.startsWith("-f") && arg.length > 2) {
          programs.push(readShellScript(arg.slice(2)));
          scriptSeen = true;
          continue;
        }
        if (options && (arg === "-v" || arg === "--assign")) {
          i++;
          continue;
        }
        if (
          options &&
          ((arg.startsWith("-v") && arg.length > 2) ||
            arg.startsWith("--assign="))
        )
          continue;
        if (options && arg.startsWith("-") && arg !== "-") continue;
        if (!scriptSeen) {
          scriptSeen = true;
          programs.push(arg);
        }
      }
      return programs;
    };
    const awkRegexEnd = (program: string, start: number): number => {
      let inClass = false;
      for (let i = start + 1; i < program.length; i++) {
        const ch = program[i];
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) return i + 1;
      }
      return program.length;
    };
    const awkRegexStart = (program: string, index: number): boolean => {
      let previous = index - 1;
      while (previous >= 0 && /\s/.test(program[previous])) previous--;
      if (previous < 0) return true;
      if ("=(:,!~{[;|&?".includes(program[previous])) return true;
      const word = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(
        program.slice(0, previous + 1),
      );
      return (
        word !== null &&
        (word[1] === "print" || word[1] === "printf" || word[1] === "return")
      );
    };
    const awkWithoutComments = (program: string): string => {
      let result = "",
        quote: '"' | "'" | null = null;
      for (let i = 0; i < program.length; i++) {
        const ch = program[i];
        if (quote) {
          result += ch;
          if (ch === "\\" && i + 1 < program.length) result += program[++i];
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          result += ch;
          continue;
        }
        if (ch === "/" && awkRegexStart(program, i)) {
          const end = awkRegexEnd(program, i);
          result += program.slice(i, end);
          i = end - 1;
          continue;
        }
        if (ch === "#") {
          result += " ";
          while (i + 1 < program.length && program[i + 1] !== "\n") {
            result += " ";
            i++;
          }
          continue;
        }
        result += ch;
      }
      return result;
    };
    const awkVariables = (
      args: string[],
      program: string,
    ): Map<string, string> => {
      const variables = new Map<string, string>();
      const assign = (text: string): void => {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(text);
        if (match) variables.set(match[1], decodeShellEscapes(match[2]));
      };
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "-v" || arg === "--assign") {
          if (i + 1 < args.length) assign(args[++i]);
        } else if (arg.startsWith("--assign=")) assign(arg.slice(9));
        else if (arg.startsWith("-v") && arg.length > 2) assign(arg.slice(2));
      }
      const cleanProgram = awkWithoutComments(program);
      for (const match of cleanProgram.matchAll(
        /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:\\.|[^"\\])*)"/g,
      ))
        variables.set(match[1], decodeShellEscapes(match[2]));
      for (const match of cleanProgram.matchAll(
        /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*'((?:\\.|[^'\\])*)'/g,
      ))
        variables.set(match[1], decodeShellEscapes(match[2]));
      return variables;
    };
    const awkExpression = (
      expression: string,
      variables: Map<string, string>,
    ): string => {
      if (expression.includes(SHELL_DYNAMIC_PLACEHOLDER))
        return SHELL_DYNAMIC_PLACEHOLDER;
      // Parentheses group an awk string expression; they do not change the
      // filename.  Strip only a pair that wraps the whole expression.
      let value = expression.trim();
      while (value.startsWith("(") && value.endsWith(")")) {
        let depth = 0,
          wraps = true,
          quote: '"' | "'" | null = null;
        for (let i = 0; i < value.length; i++) {
          const ch = value[i];
          if (quote) {
            if (ch === "\\") i++;
            else if (ch === quote) quote = null;
            continue;
          }
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === "(") depth++;
          else if (ch === ")") {
            depth--;
            if (depth === 0 && i < value.length - 1) {
              wraps = false;
              break;
            }
          }
        }
        if (!wraps || depth !== 0 || quote) break;
        value = value.slice(1, -1).trim();
      }
      const token =
        /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([A-Za-z_][A-Za-z0-9_]*)/g;
      let result = "",
        found = false,
        last = 0;
      for (const match of value.matchAll(token)) {
        const between = value.slice(last, match.index);
        if (between.replace(/[\s().]/g, "")) return SHELL_DYNAMIC_PLACEHOLDER;
        if (match[1] !== undefined) result += decodeShellEscapes(match[1]);
        else if (match[2] !== undefined) result += decodeShellEscapes(match[2]);
        else {
          const variableValue = variables.get(match[3]);
          if (variableValue === undefined) return SHELL_DYNAMIC_PLACEHOLDER;
          result += variableValue;
        }
        found = true;
        last = match.index! + match[0].length;
      }
      if (!found || value.slice(last).replace(/[\s().]/g, ""))
        return SHELL_DYNAMIC_PLACEHOLDER;
      return result;
    };
    const awkEndBlocks = (
      program: string,
    ): Array<{ start: number; end: number }> => {
      const blocks: Array<{ start: number; end: number }> = [];
      let index = 0;
      while (index < program.length) {
        const ch = program[index];
        if (ch === '"' || ch === "'") {
          const quote = ch;
          index++;
          while (index < program.length) {
            if (program[index] === "\\") index += 2;
            else if (program[index++] === quote) break;
          }
          continue;
        }
        if (ch === "/" && awkRegexStart(program, index)) {
          index = awkRegexEnd(program, index);
          continue;
        }
        if (
          program.startsWith("END", index) &&
          (index === 0 || !/[A-Za-z0-9_]/.test(program[index - 1])) &&
          !/[A-Za-z0-9_]/.test(program[index + 3] ?? "")
        ) {
          let open = index + 3;
          while (open < program.length && /\s/.test(program[open])) open++;
          if (program[open] === "{") {
            let depth = 1,
              cursor = open + 1,
              quote: '"' | "'" | null = null;
            while (cursor < program.length && depth > 0) {
              const current = program[cursor];
              if (quote) {
                if (current === "\\") cursor += 2;
                else {
                  if (current === quote) quote = null;
                  cursor++;
                }
                continue;
              }
              if (current === '"' || current === "'") {
                quote = current;
                cursor++;
                continue;
              }
              if (current === "/" && awkRegexStart(program, cursor)) {
                cursor = awkRegexEnd(program, cursor);
                continue;
              }
              if (current === "{") depth++;
              else if (current === "}" && --depth === 0) break;
              cursor++;
            }
            if (depth === 0) {
              blocks.push({ start: index, end: cursor + 1 });
              index = cursor + 1;
              continue;
            }
          }
        }
        index++;
      }
      return blocks;
    };
    const awkVariablesAt = (
      args: string[],
      program: string,
      position: number,
    ): Map<string, string> => {
      const clean = awkWithoutComments(program);
      const endBlocks = awkEndBlocks(clean);
      const containingEnd = endBlocks.find(
        (block) => position > block.start && position < block.end,
      );
      let prefix = clean.slice(0, position);
      for (const block of [...endBlocks].reverse()) {
        if (block === containingEnd || block.end > prefix.length) continue;
        prefix = `${prefix.slice(0, block.start)}${prefix.slice(block.end)}`;
      }
      return awkVariables(args, prefix);
    };
    const awkExecutionScripts = (
      programs: string[],
      args: string[],
    ): string[] => {
      const scripts: string[] = [];
      for (const program of programs) {
        const cleanProgram = awkWithoutComments(program);
        const variables = awkVariables(args, cleanProgram);
        // system() inside an awk comment is data, not a nested shell command.
        for (const match of cleanProgram.matchAll(/\bsystem\s*\(([^)]*)\)/g))
          scripts.push(awkExpression(match[1], variables));
      }
      return scripts;
    };
    const awkOutputExpressions = (
      program: string,
    ): Array<{ expression: string; index: number }> => {
      const result: Array<{ expression: string; index: number }> = [];
      let index = 0,
        inPrint = false,
        printDepth = 0;
      const wordBoundary = (at: number): boolean =>
        at === 0 || !/[A-Za-z0-9_]/.test(program[at - 1]);
      const keywordBoundary = (at: number): boolean =>
        at >= program.length || !/[A-Za-z0-9_]/.test(program[at]);
      while (index < program.length) {
        const ch = program[index];
        if (ch === '"' || ch === "'") {
          const quote = ch;
          index++;
          while (index < program.length) {
            if (program[index] === "\\") index += 2;
            else if (program[index] === quote) {
              index++;
              break;
            } else index++;
          }
          continue;
        }
        if (ch === "/" && awkRegexStart(program, index)) {
          index = awkRegexEnd(program, index);
          continue;
        }
        if (ch === "#") {
          while (index < program.length && program[index] !== "\n") index++;
          continue;
        }
        if (!inPrint) {
          const keyword = program.startsWith("printf", index)
            ? "printf"
            : program.startsWith("print", index)
              ? "print"
              : null;
          if (
            keyword &&
            wordBoundary(index) &&
            keywordBoundary(index + keyword.length)
          ) {
            inPrint = true;
            printDepth = 0;
            index += keyword.length;
            continue;
          }
        }
        if (inPrint && ch === "(") {
          printDepth++;
          index++;
          continue;
        }
        if (inPrint && ch === ")" && printDepth > 0) {
          printDepth--;
          index++;
          continue;
        }
        if (
          inPrint &&
          printDepth === 0 &&
          (ch === ";" || ch === "\n" || ch === "}")
        ) {
          inPrint = false;
          index++;
          continue;
        }
        if (
          inPrint &&
          printDepth === 0 &&
          ch === ">" &&
          program[index + 1] !== "="
        ) {
          let start = index + 1;
          if (program[start] === ">") start++;
          let cursor = start,
            depth = 0,
            quote: '"' | "'" | null = null;
          while (cursor < program.length) {
            const current = program[cursor];
            if (quote) {
              if (current === "\\") cursor += 2;
              else {
                if (current === quote) quote = null;
                cursor++;
              }
              continue;
            }
            if (current === "/" && awkRegexStart(program, cursor)) {
              cursor = awkRegexEnd(program, cursor);
              continue;
            }
            if (current === '"' || current === "'") {
              quote = current;
              cursor++;
              continue;
            }
            if (current === "#") break;
            if (current === "(") depth++;
            else if (current === ")" && depth > 0) depth--;
            if (
              depth === 0 &&
              (current === ";" || current === "\n" || current === "}")
            )
              break;
            cursor++;
          }
          const expression = program.slice(start, cursor).trim();
          if (expression) result.push({ expression, index: start });
          index = cursor;
          inPrint = false;
          printDepth = 0;
          continue;
        }
        index++;
      }
      return result;
    };
    const awkOutputTargets = (programs: string[], args: string[]): string[] => {
      const targets: string[] = [];
      for (const program of programs)
        for (const match of awkOutputExpressions(program)) {
          const target = match.expression;
          if (!target) continue;
          // Only assignments before this redirection are in scope.  A later
          // assignment must not change the target of an earlier write.
          const variables = awkVariablesAt(args, program, match.index);
          const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
          const barePath = /^[A-Za-z0-9_./-]+$/;
          if (barePath.test(target) && !identifier.test(target)) {
            targets.push(target);
            continue;
          }
          if (identifier.test(target)) {
            targets.push(
              variables.has(target)
                ? awkExpression(target, variables)
                : UNRESOLVABLE_WRITE_TARGET,
            );
            continue;
          }
          if (
            target.includes("(") ||
            target.includes('"') ||
            target.includes("'") ||
            /\s/.test(target)
          )
            targets.push(awkExpression(target, variables));
          else targets.push(target);
        }
      return targets;
    };
    const nestedShellScript = (name: string, args: string[]): string | null => {
      if (!SHELL_NAMES.has(name)) return null;
      if (args.some((arg) => arg.includes(SHELL_DYNAMIC_PLACEHOLDER)))
        return SHELL_DYNAMIC_PLACEHOLDER;
      let options = true,
        commandStringPending = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (
          commandStringPending &&
          (!options || !arg.startsWith("-") || arg === "-")
        )
          return arg;
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (
          options &&
          (arg === "-o" ||
            arg === "+o" ||
            arg === "-O" ||
            arg === "+O" ||
            arg === "--option")
        ) {
          i++;
          continue;
        }
        if (
          options &&
          (arg.startsWith("-o") || arg.startsWith("+o")) &&
          arg.length > 2
        )
          continue;
        if (options && arg.startsWith("-") && arg !== "-") {
          if (
            arg === "-c" ||
            (!arg.startsWith("--") && arg.slice(1).includes("c"))
          ) {
            if (i + 1 >= args.length) return null;
            const script = args[i + 1];
            if (script.startsWith("-") && script !== "-") {
              // Bash treats an option-looking word after -c as another
              // shell option; the following word is the command string.
              commandStringPending = true;
              continue;
            }
            return script;
          }
          continue;
        }
        break;
      }
      return null;
    };
    const shellScriptFile = (args: string[]): string | null => {
      let options = true;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (options && arg === "--") {
          options = false;
          continue;
        }
        if (
          options &&
          (arg === "-o" || arg === "+o" || arg === "-O" || arg === "+O")
        ) {
          i++;
          continue;
        }
        if (options && arg.startsWith("-") && arg !== "-") {
          if (
            arg === "-c" ||
            arg === "-s" ||
            (!arg.startsWith("--") && /[cs]/.test(arg.slice(1)))
          )
            return null;
          continue;
        }
        return arg;
      }
      return null;
    };
    const readShellScript = (target: string): string => {
      if (target.includes(SHELL_DYNAMIC_PLACEHOLDER))
        return SHELL_DYNAMIC_PLACEHOLDER;
      try {
        const canonical = canonicalizeShellPath(target);
        const file =
          canonical ?? resolveShellWritePath(activeCwd, target, oldCwd);
        return readFileSync(
          path.isAbsolute(file) ? file : path.resolve(activeCwd, file),
          "utf8",
        );
      } catch {
        return SHELL_DYNAMIC_PLACEHOLDER;
      }
    };
    const findExecs = (args: string[]): string[] => {
      const result: string[] = [];
      const start =
        args[0] && !args[0].startsWith("-") && !["!", "("].includes(args[0])
          ? args[0]
          : ".";
      const candidates: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (
          ["-name", "-path", "-iname", "-ipath"].includes(args[i]) &&
          i + 1 < args.length
        ) {
          const pattern = args[++i];
          candidates.push(
            /[*?[]/.test(pattern) ? SHELL_DYNAMIC_PLACEHOLDER : pattern,
          );
        }
      }
      for (let i = 0; i < args.length; i++) {
        const operation = args[i];
        if (!["-exec", "-execdir", "-ok", "-okdir"].includes(operation))
          continue;
        const inner: string[] = [];
        for (i++; i < args.length && args[i] !== ";" && args[i] !== "+"; i++)
          inner.push(args[i]);
        if (inner.length === 0) continue;
        const hasPlaceholder = inner.some((arg) => arg.includes("{}"));
        const readOnly = new Set([
          "cat",
          "du",
          "echo",
          "file",
          "grep",
          "head",
          "ls",
          "printf",
          "sort",
          "stat",
          "tail",
          "test",
          "uniq",
          "wc",
        ]);
        const writer = !readOnly.has(shellBasename(inner[0]));
        const replacements =
          writer && hasPlaceholder ? [SHELL_DYNAMIC_PLACEHOLDER] : [null];
        for (const replacement of replacements) {
          const substituted = inner.map((arg) =>
            replacement === null ? arg : arg.split("{}").join(replacement),
          );
          let prefix = "";
          if (writer && (operation === "-execdir" || operation === "-okdir")) {
            try {
              const resolved = resolveShellWritePath(activeCwd, start, oldCwd);
              const absolute = path.isAbsolute(resolved)
                ? resolved
                : `${activeCwd}/${resolved}`;
              if (statSync(absolute).isDirectory())
                prefix = `cd ${SHELL_DYNAMIC_PLACEHOLDER}; `;
              else prefix = `cd ${shellQuoteWord(path.dirname(absolute))}; `;
            } catch {
              prefix = `cd ${SHELL_DYNAMIC_PLACEHOLDER}; `;
            }
          }
          result.push(prefix + substituted.map(shellQuoteWord).join(" "));
        }
      }
      return result;
    };
    const wrapperValueOption = (kind: string, arg: string): boolean => {
      if (arg.includes("=")) return false;
      if (kind === "env")
        return [
          "-u",
          "--unset",
          "-C",
          "--chdir",
          "-S",
          "--split-string",
        ].includes(arg);
      if (kind === "exec") return arg === "-a" || arg === "--argv0";
      if (kind === "sudo")
        return [
          "-u",
          "--user",
          "-g",
          "--group",
          "-h",
          "--host",
          "-p",
          "--prompt",
          "-C",
          "--close-from",
          "-T",
          "--command-timeout",
          "-R",
          "-D",
          "--chdir",
          "-U",
          "--other-user",
        ].includes(arg);
      if (kind === "nice") return arg === "-n" || arg === "--adjustment";
      if (kind === "stdbuf")
        return ["-i", "-o", "-e", "--input", "--output", "--error"].includes(
          arg,
        );
      if (kind === "timeout")
        return ["-k", "-s", "--kill-after", "--signal"].includes(arg);
      return false;
    };
    const processSubstitutionScript = (inner: string): string => {
      let tokens = lex(inner);
      const processInputs = tokens.flatMap((token) =>
        token.kind === "redirect" && token.processSubstitution?.input
          ? [processSubstitutionScript(token.processSubstitution.body)]
          : [],
      );
      const pipe = tokens.findIndex(
        (token) =>
          token.kind === "control" &&
          (token.value === "|" || token.value === "|&"),
      );
      if (pipe >= 0) {
        const rest = tokens.slice(pipe + 1);
        if (
          rest.length === 0 ||
          rest.some(
            (token) =>
              token.kind !== "word" ||
              shellBasename(token.word.value) !== "cat",
          )
        )
          return SHELL_DYNAMIC_PLACEHOLDER;
        tokens = tokens.slice(0, pipe);
      }
      if (tokens.some((token) => token.kind === "control"))
        return SHELL_DYNAMIC_PLACEHOLDER;
      const words = tokens
        .filter((token) => token.kind === "word")
        .map((token) => (token.kind === "word" ? token.word.value : ""));
      if (words.length === 0) return inner;
      const name = shellBasename(words[0]);
      if (name === "echo") {
        const args = words.slice(1);
        let decode = false;
        while (args.length > 0 && /^-(?:[neE]+|-)$/.test(args[0])) {
          const option = args.shift()!;
          if (option.includes("e")) decode = true;
        }
        const output = args.join(" ");
        return decode ? decodeShellEscapes(output) : output;
      }
      if (name === "cat") {
        const files = words
          .slice(1)
          .filter((arg) => arg === "-" || !arg.startsWith("-"));
        if (files.length > 0)
          return files
            .map((file) => (file === "-" ? "" : readShellScript(file)))
            .join("");
        if (processInputs.length > 0) return processInputs.join("");
        return inner;
      }
      if (name === "printf") {
        const rawFormat = words[1];
        if (!rawFormat) return SHELL_DYNAMIC_PLACEHOLDER;
        const format = decodeShellEscapes(rawFormat);
        const values = words.slice(2);
        const decoded = values.map(decodeShellEscapes);
        if (format === "%s") return values.join("");
        if (format === "%s\n") return values.join("\n");
        if (format === "%b") return decoded.join("");
        if (format === "%b\n") return decoded.join("\n");
        if (format.includes("%")) {
          if (format.includes("%%")) return SHELL_DYNAMIC_PLACEHOLDER;
          let result = format;
          for (let index = 0; index < values.length; index++) {
            const stringAt = result.indexOf("%s");
            const bytesAt = result.indexOf("%b");
            const at =
              stringAt < 0
                ? bytesAt
                : bytesAt < 0
                  ? stringAt
                  : Math.min(stringAt, bytesAt);
            if (at < 0) return SHELL_DYNAMIC_PLACEHOLDER;
            const replacement =
              result.slice(at, at + 2) === "%b"
                ? decoded[index]
                : values[index];
            result = result.slice(0, at) + replacement + result.slice(at + 2);
          }
          return /%[sb]/.test(result) ? SHELL_DYNAMIC_PLACEHOLDER : result;
        }
        return format;
      }
      return inner;
    };
    const envSplitWords = (text: string): string[] | null => {
      const words: string[] = [];
      let value = "",
        present = false,
        quote: "'" | '"' | null = null;
      const push = (): void => {
        if (present) words.push(value);
        value = "";
        present = false;
      };
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") {
          if (ch === "'") quote = null;
          else value += ch;
          present = true;
          continue;
        }
        if (quote === '"') {
          if (ch === '"') quote = null;
          else if (ch === "\\" && i + 1 < text.length) value += text[++i];
          else value += ch;
          present = true;
          continue;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          present = true;
        } else if (ch === "\\" && i + 1 < text.length) {
          if (text[i + 1] !== "\n") value += text[i + 1];
          present = true;
          i++;
        } else if (ch === " " || ch === "\t" || ch === "\n") push();
        else {
          value += ch;
          present = true;
        }
      }
      if (quote) return null;
      push();
      return words;
    };
    const scanEnvSplitString = (text: string): void => {
      const words = envSplitWords(text);
      if (!words || words.length === 0) {
        writes.push(UNRESOLVABLE_WRITE_TARGET);
        return;
      }
      scanNestedScript(words.map(shellQuoteWord).join(" "));
    };
    const deferredExpansions: Array<{
      tokenIndex: number;
      scan: () => void;
    }> = [];
    let deferExpansions = false;
    let heredocExpansion = false;
    let lexTokenCount = 0;
    let current: string[] = [];
    let heredocScripts: string[] = [];
    let processSubstitutionScripts: string[] = [];
    let inputFiles: string[] = [];
    let inputScripts: string[] = [];
    let pipelineInput: string | null = null;
    let pipelineNext = false;
    let commandPosition = true;
    let wrapper: {
      kind: string;
      options: boolean;
      skipNext: boolean;
      lookupOnly: boolean;
      duration: boolean;
      splitString: boolean;
      chdir: string | null;
      chdirNext: boolean;
    } | null = null;
    let commandCwd: string | null = null;
    type ShellState = {
      cwd: string;
      oldCwd: string | null;
      cwdUnresolved: boolean;
    };
    type ShellScope = {
      state: ShellState;
      andOrBase: ShellState;
      pipelineBase: ShellState | null;
      pipelineNext: boolean;
      kind: "subshell" | "brace";
      restoreCwd: boolean;
      outerSkipped: boolean;
      restoreLinks: Map<string, string | null> | null;
      restoreLinkText: Map<string, string> | null;
    };
    const snapshotShellState = (): ShellState => ({
      cwd: activeCwd,
      oldCwd,
      cwdUnresolved,
    });
    const restoreShellState = (state: ShellState): void => {
      activeCwd = state.cwd;
      oldCwd = state.oldCwd;
      cwdUnresolved = state.cwdUnresolved;
      // Unlike cd/OLDPWD, ln -s has a filesystem side effect.  Retain the
      // shared virtual-link map when leaving a pipeline or subshell.
    };
    const restoreVirtualLinks = (
      links: Map<string, string | null>,
      linkText?: Map<string, string>,
    ): void => {
      virtualLinks.clear();
      for (const [link, target] of links) virtualLinks.set(link, target);
      if (linkText) {
        virtualLinkText.clear();
        for (const [link, target] of linkText)
          virtualLinkText.set(link, target);
      }
    };
    // A pipeline element and a background list run in subshells.  Keep the
    // parent state separately so cd/OLDPWD/ln changes cannot leak out.
    let pipelineBase: ShellState | null = null;
    let andOrBase: ShellState = snapshotShellState();
    let lastCommandStatus: "true" | "false" | "unknown" = "unknown";
    let skippedAndOr: {
      base: ShellState;
      links: Map<string, string | null>;
      linkText: Map<string, string>;
      writeMark: number;
      operator: "&&" | "||";
      skip: boolean;
    } | null = null;
    type ConditionalFrame = {
      kind: "if" | "while" | "until";
      base: ShellState;
      condition: boolean | null;
      bodyStarted: boolean;
      elseSeen: boolean;
      skip: boolean;
      thenState: ShellState | null;
      thenLinks: Map<string, string | null> | null;
      thenLinkText: Map<string, string> | null;
      thenWriteMark: number;
      bodyState: ShellState | null;
      bodyLinks: Map<string, string | null> | null;
      bodyLinkText: Map<string, string> | null;
      bodyWriteMark: number;
      outerSkipped: boolean;
    };
    const conditionalStack: ConditionalFrame[] = [];
    const subshellStack: ShellScope[] = [];
    let functionParen = false;
    let functionDefinitionPending = false;
    const setWrapperChdir = (directory: string): void => {
      if (!wrapper) return;
      const previous = wrapper.chdir;
      const absolute =
        path.isAbsolute(directory) ||
        directory === "~" ||
        directory.startsWith("~/") ||
        /^~[A-Za-z0-9_.-]+(?:\/|$)/.test(directory);
      wrapper.chdir =
        previous && !absolute ? `${previous}/${directory}` : directory;
    };
    let forHeader = false,
      caseHeader = false,
      casePattern = false,
      functionHeader = false;
    const finish = (): void => {
      const previousCwd = activeCwd,
        previousOldCwd = oldCwd,
        wrappedCwd = commandCwd,
        fromPipeline = pipelineNext,
        inheritedInput = fromPipeline ? pipelineInput : null;
      pipelineNext = false;
      if (wrappedCwd) activeCwd = wrappedCwd;
      if (current.length > 0) {
        if (current[0].includes(SHELL_DYNAMIC_PLACEHOLDER))
          writes.push(UNRESOLVABLE_WRITE_TARGET);
        const name = shellBasename(current[0]),
          args = current.slice(1);
        lastCommandStatus =
          name === "true" ? "true" : name === "false" ? "false" : "unknown";
        if (
          name === "return" &&
          stopAtReturn &&
          !subshellStack.some((frame) => frame.restoreLinks) &&
          !conditionalStack.some((frame) => frame.skip || frame.outerSkipped)
        )
          stopped = true;
        if (name === "printf" || name === "echo")
          pipelineInput = processSubstitutionScript(
            current.map(shellQuoteWord).join(" "),
          );
        else if (name === "cat") {
          const files = args.filter(
            (arg) => arg === "-" || !arg.startsWith("-"),
          );
          if (files.length > 0)
            pipelineInput = files
              .map((file) =>
                file === "-" ? inheritedInput : readShellScript(file),
              )
              .join("");
          else if (processSubstitutionScripts.length > 0)
            pipelineInput = processSubstitutionScripts
              .map(processSubstitutionScript)
              .join("");
          else pipelineInput = inheritedInput;
        } else if (name === "tee") pipelineInput = inheritedInput;
        else pipelineInput = null;
        if (SHELL_NAMES.has(name)) {
          for (const script of heredocScripts) scanNestedScript(script);
          for (const script of processSubstitutionScripts)
            scanNestedScript(processSubstitutionScript(script));
          for (const script of inputScripts) scanNestedScript(script);
          for (const file of inputFiles)
            scanNestedScript(readShellScript(file));
          if (inheritedInput !== null) scanNestedScript(inheritedInput);
          const file = shellScriptFile(args);
          if (file !== null) scanNestedScript(readShellScript(file));
        }
        if (name === "source" || name === ".") {
          const file = shellScriptFile(args);
          if (file !== null)
            scanNestedCurrentShellScript(readShellScript(file));
        } else if (name === "cd") {
          let options = true,
            physical = false,
            invalid = false;
          const operands: string[] = [];
          for (const arg of args) {
            if (options && arg === "--") {
              options = false;
              continue;
            }
            if (options && arg.startsWith("-") && arg !== "-") {
              if (/^-[LP]+$/.test(arg)) physical = arg.includes("P");
              else invalid = true;
              continue;
            }
            operands.push(arg);
          }
          const directory = operands.length === 1 ? operands[0] : null;
          const dynamicCd = args.some((arg) =>
            arg.includes(SHELL_DYNAMIC_PLACEHOLDER),
          );
          if (dynamicCd && operands.length <= 1 && directory !== "")
            cwdUnresolved = true;
          const changeDirectory = (raw: string): boolean => {
            if (raw.length === 0) return false;
            try {
              const resolved = resolveShellWritePath(activeCwd, raw, oldCwd);
              const logicalDestination = path.resolve(activeCwd, resolved);
              const canonicalDestination = canonicalizeShellPath(raw);
              const destination = physical
                ? canonicalDestination
                : logicalDestination;
              const existingDestination = canonicalDestination ?? destination;
              if (
                existingDestination &&
                statSync(existingDestination).isDirectory()
              ) {
                if (
                  cwdUnresolved &&
                  (!path.isAbsolute(resolved) || canonicalDestination === null)
                )
                  return false;
                oldCwd = activeCwd;
                activeCwd = physical ? existingDestination : logicalDestination;
                cwdUnresolved = false;
                return true;
              }
            } catch {
              // A failed cd leaves the shell in its previous directory.
            }
            return false;
          };
          // cd accepts exactly zero or one directory operand.  In
          // particular, never let a multi-operand invocation silently use
          // its last operand and leak that directory into the next write.
          let cdStatus: "true" | "false" | "unknown" = "unknown";
          if (invalid || operands.length > 1 || directory === "") {
            // Invalid cd: preserve both activeCwd and OLDPWD.
            cdStatus = "false";
          } else if (dynamicCd) {
            cdStatus = "unknown";
          } else if (options && directory === "-") {
            // With no OLDPWD, cd - fails and leaves the shell unchanged.
            cdStatus = oldCwd && changeDirectory(oldCwd) ? "true" : "false";
          } else if (operands.length === 0) {
            cdStatus = changeDirectory(homedir()) ? "true" : "false";
          } else if (directory !== null) {
            cdStatus = changeDirectory(directory) ? "true" : "false";
          }
          if (!args.some((arg) => arg.includes(SHELL_DYNAMIC_PLACEHOLDER)))
            lastCommandStatus = cdStatus;
        } else if (name === "ln") {
          const links = lnSymlinkTargets(args);
          if (links === null) writes.push(UNRESOLVABLE_WRITE_TARGET);
          else {
            for (const { link, target } of links) {
              if (shouldCheckWriteTarget(link, false)) recordWrite(link, false);
              const linkPath = canonicalizeShellPath(
                link,
                activeCwd,
                oldCwd,
                virtualLinks,
                false,
              );
              if (!linkPath) {
                writes.push(UNRESOLVABLE_WRITE_TARGET);
                continue;
              }
              let targetPath: string | null;
              try {
                const resolved = resolveShellWritePath(
                  activeCwd,
                  target,
                  oldCwd,
                );
                const normalized = resolved
                  .split(SHELL_SPACE_PLACEHOLDER)
                  .join(" ");
                targetPath = path.isAbsolute(normalized)
                  ? normalized
                  : `${path.dirname(linkPath)}/${normalized}`;
              } catch {
                targetPath = null;
              }
              if (!targetPath) writes.push(UNRESOLVABLE_WRITE_TARGET);
              virtualLinks.set(linkPath, targetPath);
              if (targetPath) virtualLinkText.set(linkPath, target);
              else virtualLinkText.delete(linkPath);
            }
          }
        } else if (name === "rm") {
          const recursive = args.some(
            (arg) =>
              arg === "--recursive" ||
              (arg.startsWith("-") &&
                !arg.startsWith("--") &&
                /[rR]/.test(arg)),
          );
          for (const target of rmLinkOperands(args)) {
            if (target.endsWith("/")) {
              const link = canonicalizeShellPath(
                target,
                activeCwd,
                oldCwd,
                virtualLinks,
                false,
              );
              let isLink = link !== null && virtualLinks.has(link);
              let isDirectory = false;
              if (link && !isLink) {
                try {
                  isLink = lstatSync(link).isSymbolicLink();
                  if (!isLink) {
                    const followed = canonicalizeShellPath(target);
                    isDirectory = statSync(followed ?? link).isDirectory();
                  }
                } catch {
                  isLink = false;
                  isDirectory = false;
                }
              }
              // A trailing slash never removes the symlink itself.  With
              // -r its target contents may be removed, but later ln/mv
              // operations must still see the old link.
              if (isLink || (isDirectory && !recursive)) continue;
            }
            invalidateVirtualLink(target);
          }
        } else if (name === "cp" || name === "mv") {
          for (const target of cpMvTargets(args)) {
            const followFinal = name === "cp";
            if (shouldCheckWriteTarget(target, followFinal))
              recordWrite(target, followFinal);
          }
          if (name === "mv")
            for (const { source, destination } of mvLinkPairs(args))
              moveVirtualLink(source, destination);
        } else if (name === "tee") {
          for (const target of teeTargets(args))
            if (shouldCheckWriteTarget(target)) recordWrite(target);
        } else if (name === "sed") {
          for (const target of sedInPlaceTargets(args))
            if (shouldCheckWriteTarget(target)) recordWrite(target);
          const programs = sedPrograms(args);
          for (const body of processSubstitutionScripts)
            programs.push(processSubstitutionScript(body));
          for (const program of programs) {
            if (program.includes(SHELL_DYNAMIC_PLACEHOLDER))
              writes.push(UNRESOLVABLE_WRITE_TARGET);
            for (const target of sedOutputTargets(program))
              if (shouldCheckWriteTarget(target)) recordWrite(target);
            for (const script of sedExecutionScripts(program))
              scanNestedScript(script);
          }
        } else if (name === "dd") {
          for (const target of ddTargets(args))
            if (shouldCheckWriteTarget(target)) recordWrite(target);
        } else if (name === "awk") {
          const programs = awkPrograms(args);
          for (const body of processSubstitutionScripts)
            programs.push(processSubstitutionScript(body));
          for (const program of programs)
            if (program.includes(SHELL_DYNAMIC_PLACEHOLDER))
              writes.push(UNRESOLVABLE_WRITE_TARGET);
          for (const script of awkExecutionScripts(programs, args))
            scanNestedScript(script);
          for (const target of awkOutputTargets(programs, args))
            if (shouldCheckWriteTarget(target)) recordWrite(target);
        } else if (name === "eval") {
          if (args.length > 0) scanNestedCurrentShellScript(args.join(" "));
        } else {
          const script = nestedShellScript(name, args);
          if (script !== null) scanNestedScript(script);
          if (name === "find")
            for (const inner of findExecs(args)) scanNested(inner);
        }
      }
      if (wrappedCwd) {
        activeCwd = previousCwd;
        oldCwd = previousOldCwd;
      }
      commandCwd = null;
      current = [];
      heredocScripts = [];
      processSubstitutionScripts = [];
      inputFiles = [];
      inputScripts = [];
      commandPosition = true;
      wrapper = null;
    };
    const finishPipeline = (): void => {
      if (pipelineBase) {
        restoreShellState(pipelineBase);
        pipelineBase = null;
      }
      pipelineNext = false;
    };
    const finishList = (
      kind: "sequential" | "andOr" | "background" | "pipe",
      operator?: "&&" | "||",
    ): void => {
      const preserveOuterSkip =
        skippedAndOr?.skip === true &&
        (conditionalStack.length > 0 || subshellStack.length > 0);
      if (kind === "pipe") {
        if (!pipelineBase) pipelineBase = snapshotShellState();
        finish();
        if (skippedAndOr && !preserveOuterSkip) {
          if (skippedAndOr.skip) {
            restoreShellState(skippedAndOr.base);
            restoreVirtualLinks(skippedAndOr.links, skippedAndOr.linkText);
            writes.length = skippedAndOr.writeMark;
            lastCommandStatus =
              skippedAndOr.operator === "&&" ? "false" : "true";
          }
          skippedAndOr = null;
        }
        restoreShellState(pipelineBase);
        pipelineNext = true;
        return;
      }
      finish();
      if (skippedAndOr && !preserveOuterSkip) {
        if (skippedAndOr.skip) {
          restoreShellState(skippedAndOr.base);
          restoreVirtualLinks(skippedAndOr.links, skippedAndOr.linkText);
          writes.length = skippedAndOr.writeMark;
          lastCommandStatus = skippedAndOr.operator === "&&" ? "false" : "true";
        }
        skippedAndOr = null;
      }
      if (kind === "background") {
        restoreShellState(andOrBase);
        pipelineBase = null;
        pipelineNext = false;
        andOrBase = snapshotShellState();
        return;
      }
      finishPipeline();
      if (kind === "andOr") {
        if (preserveOuterSkip) return;
        const op = operator === "||" ? "||" : "&&";
        skippedAndOr = {
          base: snapshotShellState(),
          links: new Map(virtualLinks),
          linkText: new Map(virtualLinkText),
          writeMark: writes.length,
          operator: op,
          skip:
            (op === "&&" && lastCommandStatus === "false") ||
            (op === "||" && lastCommandStatus === "true"),
        };
      } else {
        if (!preserveOuterSkip) skippedAndOr = null;
        if (kind === "sequential") andOrBase = snapshotShellState();
      }
    };
    const beginConditional = (kind: "if" | "while" | "until"): void => {
      conditionalStack.push({
        kind,
        base: snapshotShellState(),
        condition: null,
        bodyStarted: false,
        elseSeen: false,
        skip: false,
        thenState: null,
        thenLinks: null,
        thenLinkText: null,
        thenWriteMark: 0,
        bodyState: null,
        bodyLinks: null,
        bodyLinkText: null,
        bodyWriteMark: 0,
        outerSkipped:
          skippedAndOr?.skip === true &&
          !conditionalStack.some((frame) => frame.outerSkipped),
      });
    };
    const beginConditionalBody = (kind: "if" | "while" | "until"): void => {
      const frame = conditionalStack[conditionalStack.length - 1];
      if (!frame || frame.kind !== kind || frame.bodyStarted) return;
      frame.condition =
        lastCommandStatus === "true"
          ? true
          : lastCommandStatus === "false"
            ? false
            : null;
      frame.bodyStarted = true;
      frame.skip =
        kind === "until" ? frame.condition === true : frame.condition === false;
      frame.bodyState = snapshotShellState();
      frame.bodyLinks = new Map(virtualLinks);
      frame.bodyLinkText = new Map(virtualLinkText);
      frame.bodyWriteMark = writes.length;
    };
    const alternateConditional = (): void => {
      const frame = conditionalStack[conditionalStack.length - 1];
      if (!frame || frame.kind !== "if" || !frame.bodyStarted || frame.elseSeen)
        return;
      finish();
      if (
        frame.skip &&
        frame.bodyState &&
        frame.bodyLinks &&
        frame.bodyLinkText
      ) {
        restoreShellState(frame.bodyState);
        restoreVirtualLinks(frame.bodyLinks, frame.bodyLinkText);
        writes.length = frame.bodyWriteMark;
      }
      if (frame.condition !== false) {
        frame.thenState = snapshotShellState();
        frame.thenLinks = new Map(virtualLinks);
        frame.thenLinkText = new Map(virtualLinkText);
        frame.thenWriteMark = writes.length;
      }
      if (frame.condition !== false && frame.bodyState && frame.bodyLinks) {
        restoreShellState(frame.bodyState);
        restoreVirtualLinks(frame.bodyLinks, frame.bodyLinkText ?? undefined);
      }
      frame.elseSeen = true;
      frame.skip = frame.condition === true;
      if (!frame.skip) {
        frame.bodyState = snapshotShellState();
        frame.bodyLinks = new Map(virtualLinks);
        frame.bodyLinkText = new Map(virtualLinkText);
        frame.bodyWriteMark = writes.length;
      }
    };
    const endConditional = (kind: "if" | "while" | "until"): void => {
      finish();
      const frame = conditionalStack[conditionalStack.length - 1];
      if (!frame || frame.kind !== kind) return;
      if (frame.elseSeen) {
        if (
          frame.skip &&
          frame.thenState &&
          frame.thenLinks &&
          frame.thenLinkText
        ) {
          restoreShellState(frame.thenState);
          restoreVirtualLinks(frame.thenLinks, frame.thenLinkText);
          writes.length = frame.thenWriteMark;
        }
      } else if (
        frame.skip &&
        frame.bodyState &&
        frame.bodyLinks &&
        frame.bodyLinkText
      ) {
        restoreShellState(frame.bodyState);
        restoreVirtualLinks(frame.bodyLinks, frame.bodyLinkText);
        writes.length = frame.bodyWriteMark;
      }
      if (frame.outerSkipped && skippedAndOr?.skip) {
        restoreShellState(skippedAndOr.base);
        restoreVirtualLinks(skippedAndOr.links, skippedAndOr.linkText);
        writes.length = skippedAndOr.writeMark;
        skippedAndOr = null;
      }
      conditionalStack.pop();
    };
    const openSubshell = (
      kind: "subshell" | "brace" = "subshell",
      restoreCwd = true,
      isolateLinks = false,
    ): void => {
      const inheritedPipelineNext = pipelineNext;
      const inheritedLinks = isolateLinks ? new Map(virtualLinks) : null;
      const inheritedLinkText = isolateLinks ? new Map(virtualLinkText) : null;
      finish();
      subshellStack.push({
        state: snapshotShellState(),
        andOrBase,
        pipelineBase,
        pipelineNext: inheritedPipelineNext,
        kind,
        restoreCwd,
        restoreLinks: inheritedLinks,
        restoreLinkText: inheritedLinkText,
        outerSkipped:
          skippedAndOr?.skip === true &&
          !subshellStack.some((frame) => frame.outerSkipped) &&
          !conditionalStack.some((frame) => frame.outerSkipped),
      });
      pipelineBase = null;
      pipelineNext = false;
      andOrBase = snapshotShellState();
    };
    const closeSubshell = (expectedKind?: "subshell" | "brace"): boolean => {
      const top = subshellStack[subshellStack.length - 1];
      if (expectedKind && top?.kind !== expectedKind) return false;
      finish();
      finishPipeline();
      const frame = subshellStack.pop();
      if (frame) {
        if (frame.restoreCwd) restoreShellState(frame.state);
        andOrBase = frame.restoreCwd ? frame.andOrBase : snapshotShellState();
        pipelineBase = frame.pipelineBase;
        pipelineNext = frame.pipelineNext;
        if (frame.restoreLinks)
          restoreVirtualLinks(
            frame.restoreLinks,
            frame.restoreLinkText ?? undefined,
          );
        if (frame.outerSkipped && skippedAndOr?.skip) {
          restoreShellState(skippedAndOr.base);
          restoreVirtualLinks(skippedAndOr.links, skippedAndOr.linkText);
          writes.length = skippedAndOr.writeMark;
          skippedAndOr = null;
        }
      } else {
        andOrBase = snapshotShellState();
      }
      return true;
    };
    const braceGroupRunsInSubshell = (
      tokens: ShellToken[],
      start: number,
    ): boolean => {
      if (pipelineNext) return true;
      let depth = 1;
      for (let index = start + 1; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.kind !== "control") continue;
        if (token.value === "{") depth++;
        else if (token.value === "}") {
          depth--;
          if (depth === 0) {
            const next = tokens[index + 1];
            return (
              next?.kind === "control" &&
              (next.value === "|" || next.value === "|&" || next.value === "&")
            );
          }
        }
      }
      return false;
    };
    const flushDeferredExpansions = (throughTokenIndex: number): void => {
      let index = 0;
      while (index < deferredExpansions.length) {
        if (deferredExpansions[index].tokenIndex > throughTokenIndex) {
          index++;
          continue;
        }
        const [entry] = deferredExpansions.splice(index, 1);
        entry.scan();
      }
    };
    const tokens = (() => {
      deferExpansions = true;
      lexTokenCount = 0;
      try {
        return lex(command);
      } finally {
        deferExpansions = false;
        heredocExpansion = false;
      }
    })();
    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
      if (stopped) break;
      flushDeferredExpansions(tokenIndex);
      const token = tokens[tokenIndex];
      if (token.kind === "redirect") {
        if (token.processSubstitution) {
          const { body, input } = token.processSubstitution;
          scanNested(body);
          if (input) processSubstitutionScripts.push(body);
          continue;
        }
        if (token.heredoc?.body !== undefined)
          heredocScripts.push(token.heredoc.body);
        const target = token.target,
          op = token.operator;
        if (target !== null && (op === "<" || op === "<>"))
          inputFiles.push(target);
        if (target !== null && op === "<<<") inputScripts.push(target);
        const input =
          op === "<" ||
          op === "<<" ||
          op === "<<-" ||
          op === "<<<" ||
          op === "<&";
        const merge =
          op === ">&" &&
          target !== null &&
          (/^\d+$/.test(target) || target === "-");
        if (
          target !== null &&
          !input &&
          !merge &&
          shouldCheckWriteTarget(target)
        )
          recordWrite(target);
        continue;
      }
      if (token.kind === "control") {
        const op = token.value;
        if (casePattern) {
          if (op === ")") {
            casePattern = false;
            commandPosition = true;
            continue;
          }
          if (op === "(" || op === "|") continue;
          if (op === ";;" || op === ";&" || op === ";;&") {
            finishList("sequential");
            casePattern = true;
            commandPosition = true;
            continue;
          }
        }
        // Parentheses in for/case/function headers are grammar, not
        // subshell boundaries.
        if (forHeader && (op === "(" || op === ")")) {
          finish();
          pipelineNext = false;
          forHeader = false;
          commandPosition = true;
          continue;
        }
        const functionHeaderParen =
          functionDefinitionPending ||
          (current.length === 1 && !commandPosition);
        if (op === "(" && functionHeaderParen) {
          finish();
          functionParen = true;
          functionDefinitionPending = false;
          commandPosition = true;
          continue;
        }
        if (op === ")" && functionParen) {
          finish();
          functionParen = false;
          functionDefinitionPending = true;
          commandPosition = true;
          continue;
        }
        if (op === "(") {
          openSubshell();
          commandPosition = true;
          continue;
        }
        if (op === ")") {
          closeSubshell();
          commandPosition = true;
          continue;
        }
        if (op === "{") {
          const functionDefinition = functionDefinitionPending;
          functionDefinitionPending = false;
          const runsInSubshell = braceGroupRunsInSubshell(tokens, tokenIndex);
          if (functionDefinition) openSubshell("brace", true, true);
          else if (
            (skippedAndOr as { skip: boolean } | null)?.skip ||
            runsInSubshell
          )
            openSubshell("brace", runsInSubshell);
          else {
            finishList("sequential");
            openSubshell("brace", false);
          }
          commandPosition = true;
          continue;
        }
        if (op === "}") {
          if (!closeSubshell("brace")) finishList("sequential");
          commandPosition = true;
          continue;
        }
        if (
          op === ";" ||
          op === ";;" ||
          op === ";&" ||
          op === ";;&" ||
          op === "\n" ||
          op === "&" ||
          op === "&&" ||
          op === "||" ||
          op === "|" ||
          op === "|&"
        ) {
          const kind =
            op === "&"
              ? "background"
              : op === "|" || op === "|&"
                ? "pipe"
                : op === ";" ||
                    op === ";;" ||
                    op === ";&" ||
                    op === ";;&" ||
                    op === "\n"
                  ? "sequential"
                  : "andOr";
          finishList(kind, op === "&&" || op === "||" ? op : undefined);
          if (forHeader) forHeader = false;
          commandPosition = true;
          continue;
        }
        finishList("sequential");
        commandPosition = true;
        continue;
      }
      const item = token.word,
        value = item.value;
      if (caseHeader) {
        if (item.plain && value === "in") {
          caseHeader = false;
          casePattern = true;
        }
        continue;
      }
      if (casePattern || forHeader) continue;
      if (functionHeader) {
        functionHeader = false;
        continue;
      }
      if (wrapper) {
        if (wrapper.lookupOnly) continue;
        if (wrapper.skipNext) {
          if (wrapper.chdirNext) {
            setWrapperChdir(value);
            if (value.includes(SHELL_DYNAMIC_PLACEHOLDER))
              writes.push(UNRESOLVABLE_WRITE_TARGET);
            wrapper.chdirNext = false;
          } else if (wrapper.splitString) scanEnvSplitString(value);
          else if (value.includes(SHELL_DYNAMIC_PLACEHOLDER))
            writes.push(UNRESOLVABLE_WRITE_TARGET);
          wrapper.skipNext = false;
          wrapper.splitString = false;
          continue;
        }
        if (wrapper.kind === "time" && item.plain && value === "!") continue;
        if (
          wrapper.kind === "timeout" &&
          wrapper.duration &&
          !value.startsWith("-")
        ) {
          wrapper.duration = false;
          continue;
        }
        if (wrapper.options && value === "--") {
          wrapper.options = false;
          continue;
        }
        if (wrapper.options && value.startsWith("-") && value !== "-") {
          if (wrapper.kind === "command" && /[vV]/.test(value))
            wrapper.lookupOnly = true;
          if (
            wrapper.kind === "env" &&
            (value === "-S" || value === "--split-string")
          ) {
            wrapper.splitString = true;
            wrapper.skipNext = true;
            continue;
          }
          if (wrapper.kind === "env" && value.startsWith("--split-string=")) {
            scanEnvSplitString(value.slice(value.indexOf("=") + 1));
            continue;
          }
          if (
            wrapper.kind === "env" &&
            value.startsWith("-S") &&
            !value.startsWith("--") &&
            value.length > 2
          ) {
            scanEnvSplitString(value.slice(2));
            continue;
          }
          if (
            wrapper.kind === "env" &&
            (value === "-C" || value === "--chdir")
          ) {
            wrapper.chdirNext = true;
            wrapper.skipNext = true;
            continue;
          }
          if (wrapper.kind === "env" && value.startsWith("--chdir=")) {
            const directory = value.slice(value.indexOf("=") + 1);
            if (directory.includes(SHELL_DYNAMIC_PLACEHOLDER))
              writes.push(UNRESOLVABLE_WRITE_TARGET);
            else setWrapperChdir(directory);
            continue;
          }
          if (
            wrapper.kind === "env" &&
            value.startsWith("-C") &&
            !value.startsWith("--") &&
            value.length > 2
          ) {
            const directory = value.slice(2);
            if (directory.includes(SHELL_DYNAMIC_PLACEHOLDER))
              writes.push(UNRESOLVABLE_WRITE_TARGET);
            else setWrapperChdir(directory);
            continue;
          }
          if (wrapperValueOption(wrapper.kind, value)) wrapper.skipNext = true;
          continue;
        }
        if (
          (wrapper.kind === "env" || wrapper.kind === "sudo") &&
          (item.assignment || /^[A-Za-z_][A-Za-z0-9_]*=/.test(value))
        )
          continue;
        const nestedName = shellBasename(value);
        if (SHELL_WRAPPERS.has(nestedName)) {
          wrapper = {
            kind: nestedName,
            options: true,
            skipNext: false,
            lookupOnly: false,
            duration: nestedName === "timeout",
            splitString: false,
            chdir: wrapper.chdir,
            chdirNext: false,
          };
          commandPosition = false;
          continue;
        }
        if (wrapper.chdir) {
          try {
            commandCwd = physicalShellCwd(activeCwd, wrapper.chdir, oldCwd);
          } catch {
            commandCwd = path.resolve(activeCwd, wrapper.chdir);
            writes.push(UNRESOLVABLE_WRITE_TARGET);
          }
        } else commandCwd = null;
        wrapper = null;
        current = [value];
        commandPosition = false;
        continue;
      }
      if (!commandPosition) {
        current.push(value);
        continue;
      }
      if (item.plain && value === "function") {
        functionHeader = true;
        functionDefinitionPending = true;
        continue;
      }
      if (item.plain && value === "!") continue;
      if (item.plain && value === "time") {
        wrapper = {
          kind: "time",
          options: true,
          skipNext: false,
          lookupOnly: false,
          duration: false,
          splitString: false,
          chdir: null,
          chdirNext: false,
        };
        continue;
      }
      if (item.plain && (value === "for" || value === "select")) {
        forHeader = true;
        continue;
      }
      if (item.plain && value === "case") {
        caseHeader = true;
        continue;
      }
      if (
        item.plain &&
        (value === "if" || value === "while" || value === "until")
      ) {
        beginConditional(value);
        continue;
      }
      if (item.plain && SHELL_KEYWORDS.has(value)) {
        if (value === "then") beginConditionalBody("if");
        else if (value === "do") {
          const frame = conditionalStack[conditionalStack.length - 1];
          if (frame?.kind === "while" || frame?.kind === "until")
            beginConditionalBody(frame.kind);
        } else if (value === "else") alternateConditional();
        else if (value === "fi") {
          endConditional("if");
          caseHeader = false;
          casePattern = false;
        } else if (value === "done") {
          const frame = conditionalStack[conditionalStack.length - 1];
          if (frame?.kind === "while" || frame?.kind === "until")
            endConditional(frame.kind);
          else finish();
          caseHeader = false;
          casePattern = false;
        } else if (value === "esac") {
          finish();
          caseHeader = false;
          casePattern = false;
        }
        continue;
      }
      if (item.assignment) continue;
      const name = shellBasename(value);
      if (SHELL_WRAPPERS.has(name)) {
        wrapper = {
          kind: name,
          options: true,
          skipNext: false,
          lookupOnly: false,
          duration: name === "timeout",
          splitString: false,
          chdir: null,
          chdirNext: false,
        };
        continue;
      }
      current = [value];
      commandPosition = false;
    }
    if (!stopped) flushDeferredExpansions(Number.MAX_SAFE_INTEGER);
    finishList("sequential");
    const finalSkip = skippedAndOr as {
      skip: boolean;
      base: ShellState;
      links: Map<string, string | null>;
      linkText: Map<string, string>;
      writeMark: number;
    } | null;
    if (finalSkip?.skip) {
      restoreShellState(finalSkip.base);
      restoreVirtualLinks(finalSkip.links, finalSkip.linkText);
      writes.length = finalSkip.writeMark;
      skippedAndOr = null;
    }
    if (sharedState) {
      sharedState.cwd = activeCwd;
      sharedState.oldCwd = oldCwd;
      sharedState.cwdUnresolved = cwdUnresolved;
    }
    return writes;
  }

  // ── context + policy helpers (fail-safe: never throw, never block) ──

  const cwdOf = (ctx: unknown): string => {
    try {
      const cwd = (ctx as { cwd?: unknown } | null)?.cwd;
      return typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
    } catch {
      return process.cwd();
    }
  };

  const sessionIdOf = (ctx: unknown): string | null => {
    try {
      const sm = (ctx as { sessionManager?: unknown } | null)?.sessionManager;
      const sid = (sm as { getSessionId?: unknown } | null)?.getSessionId;
      if (typeof sid === "function") {
        const out = (sid as () => unknown).call(sm);
        return typeof out === "string" && out.length > 0 ? out : null;
      }
    } catch {
      // fail-safe: no session id → shared read-only views
    }
    return null;
  };

  const toolCallIdOf = (event: unknown): string | null => {
    try {
      const id = (event as { toolCallId?: unknown } | null)?.toolCallId;
      return typeof id === "string" && id.length > 0 ? id : null;
    } catch {
      return null;
    }
  };

  /**
   * The attention cue before a human prompt (same idiom as the
   * permission-gate): TUI only, best-effort — a cue failure never blocks
   * the prompt.
   */
  function playAttentionCue(cwd: string, ctx: ExtensionContext): void {
    try {
      if (ctx.mode !== "tui") return;
      playCue("attention", readAudioCluesSettings(cwd), ctx);
    } catch (err) {
      console.debug("[security] attention cue failed:", err);
    }
  }

  /** Turn a declined confirm into the right reason while /away is active. */
  const deniedReason = (ctx: ExtensionContext, interactiveReason: string) => {
    const awayMode = getAwayMode(sessionIdOf(ctx));
    return awayMode === null
      ? interactiveReason
      : awayDangerousNote({ mode: awayMode });
  };

  /**
   * The single human checkpoint used by EVERY confirm in this extension:
   * the attention cue first (TUI only, never throws), then the confirm
   * wrapped in a beginHumanWait/endHumanWait bracket (try/finally) so the
   * in-flight tool call counts as "blocked on a human" for exactly the
   * duration of the prompt. Fail-closed: a thrown or cancelled confirm
   * resolves to false (the caller then blocks). While /away is active the
   * confirm never opens; the caller blocks with the away note instead.
   */
  async function askHuman(
    ctx: ExtensionContext,
    toolCallId: string | null,
    title: string,
    message: string,
  ): Promise<boolean> {
    if (getAwayMode(sessionIdOf(ctx)) !== null) return false;
    playAttentionCue(cwdOf(ctx), ctx);
    const waitId = toolCallId ?? `security-${Date.now()}`;
    beginHumanWait(waitId);
    let ok: boolean;
    try {
      ok = (await ctx.ui.confirm(title, message)) === true;
    } catch (err) {
      console.debug(`[security] confirm failed for "${title}":`, err);
      ok = false;
    } finally {
      endHumanWait(waitId);
    }
    return ok;
  }

  /**
   * Effective policy for one NORMALIZED path against an already-loaded
   * view. Precedence, first hit wins:
   *   1. view.sessionEntries — this session's /insecure-session PER-PATH
   *      entry for exactly this path (per-entry beats blanket: a targeted
   *      session policy is the more specific intent);
   *   2. view.session — the /insecure-session blanket (applies to EVERY
   *      path);
   *   3. view.entries — the exact-path settings entry (trusted project →
   *      global, first wins);
   *   4. null — no policy: the stock behavior for that path.
   */
  const pathPolicyFor = (
    normalizedPath: string,
    view: PathPolicyView,
  ): SecurityPolicy | null => {
    const sessionEntry = view.sessionEntries?.get(normalizedPath);
    if (sessionEntry) return sessionEntry;
    if (view.session) return view.session;
    const entry = view.entries.get(normalizedPath);
    return entry ? entry.policy : null;
  };

  /** True for plain (non-null, non-array) objects — the per-entry store shape. */
  const isPlainObjectValue = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  /**
   * Extract a lexed write TARGET and run it through the single path-policy
   * key rule (normalizePathPolicyKey: ~-expand, cwd-resolve, symlink-aware
   * canonicalization). Dynamic shell expansions and the unresolved sentinel
   * return null; the caller then keeps the UNCONDITIONAL block instead of
   * loosening the check on a parse failure.
   */
  function extractWriteTarget(
    rawTarget: string | undefined,
    cwd: string,
  ): string | null {
    if (
      typeof rawTarget !== "string" ||
      rawTarget.length === 0 ||
      rawTarget === UNRESOLVABLE_WRITE_TARGET
    )
      return null;
    if (rawTarget.includes(SHELL_DYNAMIC_PLACEHOLDER)) return null;
    if (rawTarget.startsWith(NO_FOLLOW_WRITE_TARGET))
      return rawTarget.slice(NO_FOLLOW_WRITE_TARGET.length);
    let t = rawTarget;
    if (t.length === 0) return null;
    t = t.split(SHELL_SPACE_PLACEHOLDER).join(" ");
    // Preserve the historical .env.example policy alias: the old H1
    // expression captured its .env base, so an allow on .env lifts it.
    const parts = t.split("/");
    if (parts[parts.length - 1] === ".env.example")
      parts[parts.length - 1] = ".env";
    return canonicalizeWriteTarget(cwd, parts.join("/")); // null on failure
  }

  // The three sandbox scopes + their env-override names + stock defaults —
  // the same values, precedence (session override → env → trusted project
  // → global → pkg → default "ask") and labels the gate's /sandbox status
  // uses, so the two status views read the same shared sources and can't
  // drift apart.
  const SANDBOX_SCOPES = ["python", "typescript", "dangerous"] as const;
  type SandboxScope = (typeof SANDBOX_SCOPES)[number];
  const SANDBOX_ENV: Record<SandboxScope, string> = {
    python: "LITTLE_CODER_SANDBOX_PYTHON",
    typescript: "LITTLE_CODER_SANDBOX_TYPESCRIPT",
    dangerous: "LITTLE_CODER_SANDBOX_DANGEROUS",
  };
  const DEFAULT_SANDBOX: Record<SandboxScope, SecurityPolicy> = {
    python: "ask",
    typescript: "ask",
    dangerous: "ask",
  };

  /** Effective sandbox policy + source label for one scope (never throws). */
  const sandboxPolicyFor = (
    cwd: string,
    sessionId: string | null,
    scope: SandboxScope,
  ): { policy: SecurityPolicy; source: string } => {
    let policy: SecurityPolicy = DEFAULT_SANDBOX[scope];
    let source = "default";
    try {
      const r = resolveLittleCoderSettings(cwd);
      const trusted = isProjectTrustedFailClosed(cwd, r.defaultProjectTrust);
      const candidates: Array<[string, Record<string, unknown> | null]> = [];
      if (trusted && r.project)
        candidates.push(["project .pi/settings.json", r.project]);
      if (r.global) candidates.push(["global settings", r.global]);
      if (r.pkg) candidates.push(["pkg .pi/settings.json", r.pkg]);
      for (const [label, ns] of candidates) {
        const sb = (ns ?? undefined)?.sandbox;
        if (sb && typeof sb === "object" && !Array.isArray(sb)) {
          const parsed = parseSecurityPolicy(
            (sb as Record<string, unknown>)[scope],
          );
          if (parsed) {
            policy = parsed;
            source = label;
            break; // first match wins: project > global > pkg
          }
        }
      }
      const envPolicy = parseSecurityPolicy(process.env[SANDBOX_ENV[scope]]);
      if (envPolicy) {
        policy = envPolicy;
        source = `env ${SANDBOX_ENV[scope]}`;
      }
      const overrides = sessionId
        ? readSecuritySessionOverrides(sessionId)
        : null;
      const sessionPolicy = parseSecurityPolicy(overrides?.[scope]);
      if (sessionPolicy) {
        policy = sessionPolicy;
        source = "session";
      }
    } catch {
      // fail-safe: keep the defaults (the gate does the same)
    }
    return { policy, source };
  };

  const sandboxStatusLine = (cwd: string, sessionId: string | null): string =>
    SANDBOX_SCOPES.map((scope) => {
      const { policy, source } = sandboxPolicyFor(cwd, sessionId, scope);
      return `${scope}=${policy} [${source}]`;
    }).join(", ");

  /** Status line for the prefix-policy family, with source labels.
   *  The session scope lists the blanket (session=… [session]) and every
   *  per-entry override ("prefix" = policy [session]). Exact approvals are
   *  shown separately as allow even when the underlying entry/blanket is
   *  ask or deny; the ordinary policy remains visible for siblings. */
  const prefixStatusLine = (views: SecurityViews): string => {
    const parts: string[] = [];
    const pp = views.prefixSources;
    if (pp.session) {
      if (pp.session.blanket)
        parts.push(`session=${pp.session.blanket} [session]`);
      for (const [prefix, policy] of pp.session.entries)
        parts.push(`"${prefix}" = ${policy} [session]`);
    }
    for (const command of pp.exactPrefixes ?? []) {
      const ordinary = pp.session?.entries.get(command);
      const blanket = pp.session?.blanket;
      const ordinaryNote = ordinary
        ? `; ordinary=${ordinary}`
        : blanket
          ? `; blanket=${blanket}`
          : "";
      parts.push(`"${command}" = allow [session, exact${ordinaryNote}]`);
    }
    const scopes: Array<
      ["project" | "repo" | "global", PrefixScopeMap | null]
    > = [
      ["project", pp.project],
      ["repo", pp.repo],
      ["global", pp.global],
    ];
    for (const [source, scope] of scopes) {
      if (!scope) continue;
      for (const [prefix, policy] of scope)
        parts.push(`"${prefix}" = ${policy} [${source}]`);
    }
    if (pp.env.length > 0)
      parts.push(
        `env: ${pp.env.map((p) => `"${p}"`).join(", ")} [env, allow-only]`,
      );
    // A doc that still carries the legacy bash_allow key (a failed
    // migration write) is served by the gate from that key — say so,
    // because those entries are not part of security.prefixes and would
    // otherwise be silently absent from this list.
    if (views.legacyBashAllow.project)
      parts.push(
        "legacy bash_allow key in this repo's .pi/settings.json (migration write failed — its entries are still served)",
      );
    if (views.legacyBashAllow.global)
      parts.push(
        "legacy bash_allow key in your global settings (migration write failed — its entries are still served)",
      );
    return parts.length > 0
      ? parts.join("; ")
      : "no entries (stock allowlist behavior)";
  };

  // The built-in (stock) protected-path layers, rendered in the status so
  // the always-on defaults are visible even with zero user entries.
  // Display-only — the actual matching uses the pattern lists above.
  const BUILTIN_PATH_DENY =
    "deny (built-in): .env, .dev.vars, node_modules/, .git/, *.pem|*.key, SSH keys, .ssh/, secrets.*, credentials*";
  const BUILTIN_PATH_ASK =
    "ask (built-in): package-lock.json, yarn.lock, pnpm-lock.yaml";

  /** Status line for the path-policy family: the built-in stock layers
   *  (always shown), then the session blanket/per-path entries, then the
   *  user's per-path entries with their source. */
  const pathStatusLine = (view: PathPolicyView): string => {
    const parts: string[] = [BUILTIN_PATH_DENY, BUILTIN_PATH_ASK];
    if (view.session) parts.push(`session=${view.session} [session]`);
    for (const [keyPath, policy] of view.sessionEntries)
      parts.push(`"${keyPath}" = ${policy} [session]`);
    for (const [keyPath, entry] of view.entries)
      parts.push(`"${keyPath}" = ${entry.policy} [${entry.source}]`);
    return parts.join("; ");
  };

  /**
   * The unified shell checks for ANY channel that runs shell commands:
   * the `bash` tool and the gate's `dangerous_tool` execution channel
   * (same `command` input field).
   *
   * bash channel — in order:
   *  1. Gate-approval marker: if the gate (always loaded before the
   *     security extension) just obtained EXPLICIT human approval for
   *     this exact tool call, consume the marker and skip the
   *     destructive-pattern confirm (the double-prompt fix — the gate's
   *     "Command not on the allowlist — run it?" already covered this exact command).
   *  2. Effective prefix policy PER SEGMENT (the gate's quote-aware
   *     segment scanner splits top-level `;`/`&&`/`||`/`|`/newline; the
   *     strictest hit wins: deny > ask > allow > none — the same rule the
   *     gate's evaluateBashGated applies, so `cd x && rm y` is blocked
   *     here exactly when it is blocked there). deny → block (hard block,
   *     reachable in accept-all mode where the gate is skipped);
   *     ask → a single confirm (covers any destructive pattern in one
   *     checkpoint); allow → skip the destructive confirm; none → today's
   *     destructive-pattern confirm. A command the scanner cannot split
   *     (forbidden operators like `>` or a dangling separator) falls back
   *     to the whole-command walk: the gate already treats any such bash
   *     command as the "dangerous" scope (a human checkpoint), and the
   *     dangerous_tool channel has its own confirm.
   *
   * dangerous_tool channel — NO destructive confirm: the tool's own
   *     "Command not on the allowlist — run it?" prompt inside execute() is the
   *     single human checkpoint for that exact command. Only the prefix
   *     deny block (deny beats the escape hatch) and H1 run here.
   *
   * H1 (both channels, every case): the protected-path write block, now
   *     consulting the TARGET's per-path policy first (deny → block,
   *     ask → confirm, allow → one info notify, none or extraction
   *     failure → today's unconditional block).
   */
  const checkShellCommand = async (
    toolName: "bash" | "dangerous_tool",
    command: string,
    toolCallId: string | null,
    ctx: ExtensionContext,
  ): Promise<BlockResult | undefined> => {
    const cwd = cwdOf(ctx);
    const sessionId = sessionIdOf(ctx);
    // One fresh read of the policy sources for this decision batch (the
    // prefix walk + the path view) — loadSecurityViews is deliberately
    // unmemoized: policy edits apply to the very next call.
    const views: SecurityViews = loadSecurityViews(cwd, sessionId);
    const writeTargets = scanProtectedWriteTargets(
      command,
      cwd,
      0,
      views.pathView,
    );

    // The gate marks approval per unique toolCallId on its ask prompt; a
    // missing or already-consumed marker fails safe (the confirm still
    // fires — never a skipped checkpoint). dangerous_tool calls never
    // pass the gate's ask, so the marker is only consulted on bash.
    const gateApproved =
      toolName === "bash" &&
      toolCallId !== null &&
      consumeGateApproval(toolCallId);

    // Strictest-wins prefix walk, one hit per segment (see the channel
    // docs above). `prefix` starts as a no-hit sentinel (policy null —
    // the same shape the old whole-command walk returned for an
    // unmatched command) and holds the strictest hit found so far; the
    // deny reason below names the winning hit.
    let prefix: ReturnType<typeof effectivePrefixPolicyForSources> = {
      policy: null,
      prefix: null,
      source: null,
    };
    const walkSegment = (segment: string): void => {
      const hit = effectivePrefixPolicyForSources(segment, views.prefixSources);
      if (!hit.policy) return;
      if (
        prefix.policy === null ||
        PREFIX_POLICY_STRICTNESS[hit.policy] >
          PREFIX_POLICY_STRICTNESS[prefix.policy]
      )
        prefix = hit;
    };
    const segments = scanBashSegments(command);
    // Per-segment candidates PLUS the whole command as one more candidate:
    // a prefix written against the literal full command (spanning a
    // separator) still counts, and strictest-wins keeps the walk never
    // weaker than the old whole-command match (a whole-command deny must
    // beat a segment allow, not just fill in when segments found nothing).
    const candidates =
      segments && segments.length > 0 ? [...segments, command] : [command];
    for (const candidate of candidates) walkSegment(candidate);
    if (prefix.policy === "deny") {
      return {
        block: true,
        reason:
          `security prefix policy 'deny' for command prefix ` +
          `"${prefix.prefix ?? ""}" (source: ${prefix.source}) — ` +
          `/security-prefix ${prefix.prefix ?? ""}default removes it`,
      };
    }

    if (toolName === "bash") {
      if (!gateApproved && prefix.policy === "ask") {
        // Single confirm for this command (covers any destructive
        // pattern — one checkpoint, no double prompt).
        if (!ctx.hasUI)
          return {
            block: true,
            reason: `security prefix policy 'ask' (source: ${prefix.source}) but no UI to confirm`,
          };
        const ok = await askHuman(
          ctx,
          toolCallId,
          "Command requires confirmation",
          `Security policy 'ask' applies to this command (prefix "${prefix.prefix ?? ""}", source: ${prefix.source}).\n\n$ ${command}`,
        );
        if (!ok)
          return {
            block: true,
            reason: deniedReason(
              ctx,
              `security prefix policy 'ask' (source: ${prefix.source}) denied by user`,
            ),
          };
      } else if (!gateApproved && prefix.policy === null) {
        // A `find … -exec CMD …` clause runs CMD on every matched file, so
        // the whole command's danger is CMD's danger. Treat a find as
        // destructive only when it carries a non-exec destructive verb
        // (-delete/-fprint*) or some exec INNER command is itself destructive
        // (rm -rf, sudo, a protected write, a nested destructive find, …). A
        // plain search, or `find … -exec grep … {} \;`, is NOT destructive and
        // must not be confirmed — matching the permission-gate, which
        // auto-approves it.
        const innerIsDestructive = (inner: string, depth = 0): boolean => {
          if (depth >= 4) return true; // fail closed on deep nesting
          for (const { pattern, desc } of dangerousCommands) {
            if (desc.startsWith("find")) {
              // A nested find is judged structurally, not by its coarse regex.
              const a = analyzeFindSegment(inner);
              if (a.isFind) {
                if (a.destructive.length) return true;
                for (const e of a.execs)
                  if (e.inner.trim() && innerIsDestructive(e.inner, depth + 1))
                    return true;
              }
              continue;
            }
            if (pattern.test(inner)) return true;
          }
          if (
            scanProtectedWriteTargets(inner, cwd, 0, views.pathView).length > 0
          )
            return true;
          return false;
        };
        const findIsDestructive = (cmd: string): boolean => {
          const segs = scanBashSegments(cmd);
          const list = segs && segs.length > 0 ? segs : [cmd];
          for (const seg of list) {
            const a = analyzeFindSegment(seg);
            if (!a.isFind) continue;
            if (a.destructive.length) return true;
            for (const e of a.execs)
              if (e.inner.trim() && innerIsDestructive(e.inner)) return true;
          }
          return false;
        };
        // Carve-out: a provably `/tmp`-scoped delete (an rm/find whose every
        // path is under /tmp — see _shared/tmp-delete) never needs the
        // destructive always-confirm when the dangerous scope is `ask` or
        // `allow`. The permission gate performs the same auto-allow. `deny`
        // remains strict, as does every destructive command outside /tmp.
        const dangerousPolicy = sandboxPolicyFor(
          cwd,
          sessionId,
          "dangerous",
        ).policy;
        const awayMode = getAwayMode(sessionId);
        // In pass mode the gate's policy-only decision is the execution
        // decision: dangerous=allow means no second destructive confirm.
        // In disable mode an ordinary bash auto-allow still flows, but
        // accept-all skips that gate, so disable must reject instead of
        // accidentally turning the security net into an auto-approval.
        const awayPolicyAllow =
          awayMode !== null &&
          dangerousPolicy === "allow" &&
          (awayMode === "pass" ||
            process.env.LITTLE_CODER_PERMISSION_MODE !== "accept-all");
        const relaxTmpDelete =
          (dangerousPolicy === "ask" || dangerousPolicy === "allow") &&
          isPureTmpDeletion(command);
        for (const { pattern, desc } of dangerousCommands) {
          if (pattern.test(command)) {
            // A find only confirms when it truly runs something destructive.
            if (desc.startsWith("find") && !findIsDestructive(command))
              continue;
            if (awayMode !== null) {
              // Away/pass may execute policy-approved work without a
              // prompt. A pure /tmp delete is also pre-approved by the gate
              // under ask; away/disable must still reject it.
              if (awayPolicyAllow || (awayMode === "pass" && relaxTmpDelete))
                break;
              return {
                block: true,
                reason: awayDangerousNote({ mode: awayMode }),
              };
            }
            // A provably /tmp delete is exactly the recursive `rm -rf` /
            // `find -delete` this relaxation covers; no other destructive
            // pattern (sudo, mkfs, git clean, …) may be skipped on its basis.
            if (
              relaxTmpDelete &&
              (desc === "recursive delete" || desc.startsWith("find"))
            )
              continue;
            if (!ctx.hasUI)
              return {
                block: true,
                reason: `Blocked ${desc} (no UI to confirm)`,
              };
            const ok = await askHuman(
              ctx,
              toolCallId,
              `Dangerous command: ${desc}`,
              command,
            );
            if (!ok)
              return {
                block: true,
                reason: deniedReason(ctx, `Blocked ${desc} by user`),
              };
            break;
          }
        }
      }
      // gateApproved or prefix 'allow' → one explicit approval/allow is
      // one intent: no destructive confirm on top of it.
    }

    // Check every protected write target. A per-path 'allow' on one target
    // must never weaken the check on a second target in the same command.
    for (const rawTarget of writeTargets) {
      const target = extractWriteTarget(rawTarget, cwd);
      const policy = target ? pathPolicyFor(target, views.pathView) : null;
      if (policy === "allow") {
        if (ctx.hasUI)
          ctx.ui.notify(
            `Allowed ${toolName} write to ${target} (security policy 'allow')`,
            "info",
          );
        continue;
      }
      if (policy === "deny") {
        return {
          block: true,
          reason: `security path policy 'deny' for ${target}`,
        };
      }
      if (policy === "ask") {
        // The gate's explicit approval of THIS exact command covers every
        // write in it.
        if (!(toolName === "bash" && gateApproved)) {
          if (!ctx.hasUI)
            return {
              block: true,
              reason: `security path policy 'ask' for ${target} but no UI to confirm`,
            };
          const ok = await askHuman(
            ctx,
            toolCallId,
            "Write to protected path?",
            `Security policy 'ask' applies to ${target}.\n\n$ ${command}`,
          );
          if (!ok)
            return {
              block: true,
              reason: deniedReason(
                ctx,
                `user blocked ${toolName} write to ${target} (security policy 'ask')`,
              ),
            };
        }
        continue;
      }
      // 'none' (or target extraction failed): unconditional block.
      if (ctx.hasUI)
        ctx.ui.notify(`Blocked ${toolName} write to protected path`, "warning");
      return {
        block: true,
        reason: "Bash command writes to protected path",
      };
    }
    return undefined;
  };

  pi.on("tool_call", async (event, ctx) => {
    const ev = event as {
      toolName: string;
      toolCallId?: string;
      input?: Record<string, unknown>;
    };
    if (ev.toolName === "bash" || ev.toolName === "dangerous_tool") {
      const input = ev.input as { command?: unknown };
      const command = typeof input?.command === "string" ? input.command : "";
      if (command === "") return undefined;
      return await checkShellCommand(
        ev.toolName as "bash" | "dangerous_tool",
        command,
        toolCallIdOf(event),
        ctx,
      );
    }

    if (
      ev.toolName === "write" ||
      ev.toolName === "edit" ||
      ev.toolName === "delete"
    ) {
      // delete is gated here like write/edit so .env/keys/.git stay
      // un-removable: a session-tracked scratch file is NOT automatically
      // safe to delete — protected paths win in every mode.
      //
      // Per-tool verbs: user-facing lines name the actual operation.
      // The `if` above already narrowed toolName to exactly this set, so
      // the verb IS toolName. Pinned by security.test.ts.
      const verb = ev.toolName;
      const confirmTitle = verb === "delete" ? "Deleting" : "Modifying";
      const input = ev.input as Record<string, unknown>;
      const rawPath = getToolPath(input);
      if (!rawPath) return undefined;
      // Keep the raw spelling until canonicalization: path.normalize()
      // would collapse `link/..` before a symlink can be resolved.
      const filePath = path.normalize(rawPath);
      const cwd = cwdOf(ctx);
      const sessionId = sessionIdOf(ctx);
      const toolCallId = toolCallIdOf(event);
      // Per-path policy for THIS EXACT canonical target (shared keying
      // rule: ~-expanded, cwd-resolved, symlink-aware — the same key
      // /security-path stores and the H1 shell-write extraction produces).
      // One fresh read: policy edits apply immediately.
      const pathView = effectivePathPolicies(cwd, sessionId);
      const policyKey =
        verb === "delete"
          ? canonicalizeDeleteTarget(cwd, rawPath)
          : canonicalizeWriteTarget(cwd, rawPath);
      const canonicalPath = policyKey ?? filePath;
      const policy = policyKey ? pathPolicyFor(policyKey, pathView) : null;
      // Check the raw and canonical forms.  The raw form remains a
      // fail-safe guard when realpath canonicalization fails; the canonical
      // form catches protected directories reached through an alias.
      const matchesProtectedPath = (pattern: RegExp): boolean =>
        pattern.test(rawPath) ||
        pattern.test(filePath) ||
        pattern.test(canonicalPath);
      if (
        policyKey === null &&
        !protectedPaths.some(({ pattern }) => matchesProtectedPath(pattern))
      ) {
        // Do not turn an unresolved symlink (notably ELOOP) into a
        // policy-less pass. Delete uses the non-strict canonicalizer above
        // only for a regular-file/child shape, so notes.md/sub.md still
        // reaches the session-delete tracker; true loops remain blocked.
        // Raw hard-protected paths fall through to the checks below.
        return {
          block: true,
          reason: `Could not resolve write target: ${filePath}`,
        };
      }
      if (policy === "allow") {
        // An explicit 'allow' lifts the hard block (and the soft confirm)
        // for exactly this path. When a formerly hard-blocked write
        // passes, name the path once (visibility, not silence).
        if (ctx.hasUI) {
          const hard = protectedPaths.find((p) =>
            matchesProtectedPath(p.pattern),
          );
          if (hard)
            ctx.ui.notify(
              `Allowed ${verb} to ${hard.desc}: ${filePath} (security policy 'allow')`,
              "info",
            );
        }
        return undefined;
      }
      if (policy === "deny") {
        if (ctx.hasUI)
          ctx.ui.notify(
            `Blocked ${verb} to ${filePath} (security policy 'deny')`,
            "warning",
          );
        return {
          block: true,
          reason: `security path policy 'deny' for ${filePath}`,
        };
      }
      if (policy === "ask") {
        if (!ctx.hasUI)
          return {
            block: true,
            reason: `security path policy 'ask' for ${filePath} but no UI to confirm`,
          };
        const ok = await askHuman(
          ctx,
          toolCallId,
          `${confirmTitle} (security policy 'ask')`,
          `Security policy 'ask' applies to ${filePath}.\nAre you sure you want to ${verb === "delete" ? "delete" : "modify"} ${filePath}?`,
        );
        if (!ok)
          return {
            block: true,
            reason: deniedReason(
              ctx,
              `User blocked ${verb} to ${filePath} (security policy 'ask')`,
            ),
          };
        return undefined;
      }

      // policy 'none' → today's hardcoded behavior:
      for (const { pattern, desc } of protectedPaths) {
        if (matchesProtectedPath(pattern)) {
          if (ctx.hasUI)
            ctx.ui.notify(`Blocked ${verb} to ${desc}: ${filePath}`, "warning");
          return { block: true, reason: `Protected path: ${desc}` };
        }
      }
      for (const { pattern, desc } of softProtectedPaths) {
        if (matchesProtectedPath(pattern)) {
          if (!ctx.hasUI)
            return { block: true, reason: `Protected path (no UI): ${desc}` };
          const ok = await askHuman(
            ctx,
            toolCallId,
            `${confirmTitle} ${desc}`,
            `Are you sure you want to ${verb === "delete" ? "delete" : "modify"} ${filePath}?`,
          );
          if (!ok)
            return {
              block: true,
              reason: deniedReason(ctx, `User blocked ${verb} to ${desc}`),
            };
          break;
        }
      }
    }
    return undefined;
  });

  // ── /security command family ─────────────────────────────────────────
  // little_coder.security.* — the four policy families: the sandbox
  // scopes (python/typescript/dangerous, shared with /sandbox), per-path
  // policies, per-prefix policies (the unified home of /allow, /deny and
  // the retired bash_allow allowlist), and the session-only overrides
  // (shared with /sandbox-session). All readers are fresh per call, so
  // every write is active immediately.

  /** Parse command args: --global flag + positional tokens. */
  const parseCommandArgs = (
    args: unknown,
  ): {
    tokens: string[];
    global: boolean;
  } => {
    const tokens: string[] = [];
    let global = false;
    for (const t of String(args ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)) {
      if (t === "--global") global = true;
      else tokens.push(t);
    }
    return { tokens, global };
  };

  /** Human label for where a prefix policy came from (status messages). */
  const policySourceLabel = (source: string | null): string => {
    switch (source) {
      case "session":
        return "this session's /insecure-session blanket";
      case "project":
        return "the project's .pi/settings.json (project is trusted)";
      case "repo":
        return "your global settings (this repo's scope)";
      case "global":
        return "your global settings (the global scope)";
      case "env":
        return "the LITTLE_CODER_BASH_ALLOW env var";
      default:
        return "another source";
    }
  };

  /**
   * Read-modify-write little_coder.security.paths[key] in the chosen
   * scope: the trusted project's .pi/settings.json by default (an
   * untrusted repo never receives project-scope entries — fail-closed),
   * the user-global file with --global or when the repo is untrusted.
   * policy=null removes the entry (pruning now-empty containers).
   * changed=false → the value was already correct (or absent for
   * 'default'): the file's mtime is left untouched.
   */
  async function updatePathPolicy(
    cwd: string,
    key: string,
    policy: SecurityPolicy | null,
    global: boolean,
  ): Promise<{
    ok: boolean;
    path: string;
    changed: boolean;
    toProject: boolean;
    error?: string;
  }> {
    let toProject: boolean;
    try {
      toProject =
        !global &&
        isProjectTrustedFailClosed(
          cwd,
          resolveLittleCoderSettings(cwd).defaultProjectTrust,
        );
    } catch {
      toProject = false; // fail closed → global file
    }
    let changed = false;
    const mutate = (doc: Record<string, unknown>): void | false => {
      const nsRaw = doc.little_coder;
      const ns =
        nsRaw !== null && typeof nsRaw === "object" && !Array.isArray(nsRaw)
          ? (nsRaw as Record<string, unknown>)
          : null;
      const secRaw = ns ? ns.security : undefined;
      const sec =
        secRaw !== null && typeof secRaw === "object" && !Array.isArray(secRaw)
          ? (secRaw as Record<string, unknown>)
          : null;
      const pathsRaw = sec ? sec.paths : undefined;
      const paths =
        pathsRaw !== null &&
        typeof pathsRaw === "object" &&
        !Array.isArray(pathsRaw)
          ? (pathsRaw as Record<string, unknown>)
          : null;
      // Decide BEFORE mutating: a no-op leaves the doc (and the file's
      // mtime) untouched.
      if (policy !== null) {
        if (paths && paths[key] === policy) return false;
      } else {
        if (!paths || !(key in paths)) return false;
      }
      const ns2: Record<string, unknown> = ns ?? (doc.little_coder = {});
      const sec2: Record<string, unknown> = sec ?? (ns2.security = {});
      const paths2: Record<string, unknown> = paths ?? (sec2.paths = {});
      if (policy !== null) {
        paths2[key] = policy;
      } else {
        delete paths2[key];
        if (Object.keys(paths2).length === 0) delete sec2.paths;
        if (Object.keys(sec2).length === 0) delete ns2.security;
      }
      changed = true;
    };
    const result = toProject
      ? await updateSettingsFile(path.join(cwd, ".pi", "settings.json"), mutate)
      : await updateGlobalSettings(mutate);
    return { ...result, changed, toProject };
  }

  /**
   * Read-modify-write one prefix policy in
   * little_coder.security.prefixes (the unified home of /allow, /deny and
   * the retired bash_allow key) — always the user-global settings file,
   * scope = the shared "global" key (--global) or the CURRENT repo's
   * canonical key (default), the same scoping /allow uses.
   * policy=null removes the entry. changed=false → unchanged (mtime
   * untouched).
   */
  async function updatePrefixPolicy(
    cwd: string,
    prefix: string,
    policy: SecurityPolicy | null,
    global: boolean,
  ): Promise<{ ok: boolean; path: string; changed: boolean; error?: string }> {
    const repoKey = canonicalRepoKey(cwd);
    let changed = false;
    const result = await updateGlobalSettings((doc) => {
      const nsRaw = doc.little_coder;
      const ns =
        nsRaw !== null && typeof nsRaw === "object" && !Array.isArray(nsRaw)
          ? (nsRaw as Record<string, unknown>)
          : null;
      const secRaw = ns ? ns.security : undefined;
      const sec =
        secRaw !== null && typeof secRaw === "object" && !Array.isArray(secRaw)
          ? (secRaw as Record<string, unknown>)
          : null;
      const docParsed = parsePrefixDoc(sec ? sec.prefixes : undefined) ?? {
        global: null,
        repos: null,
      };
      const globalMap = new Map<string, SecurityPolicy>();
      if (docParsed.global)
        for (const [k, v] of docParsed.global) globalMap.set(k, v);
      const reposMap = new Map<string, PrefixScopeMap>();
      if (docParsed.repos)
        for (const [k, v] of docParsed.repos) reposMap.set(k, v);
      if (global) {
        if (policy !== null) {
          if (globalMap.get(prefix) !== policy) {
            globalMap.set(prefix, policy);
            changed = true;
          }
        } else if (globalMap.delete(prefix)) {
          changed = true;
        }
      } else {
        const scope =
          reposMap.get(repoKey) ?? new Map<string, SecurityPolicy>();
        if (policy !== null) {
          if (scope.get(prefix) !== policy) {
            scope.set(prefix, policy);
            changed = true;
          }
        } else if (scope.delete(prefix)) {
          changed = true;
        }
        if (scope.size > 0) reposMap.set(repoKey, scope);
        else reposMap.delete(repoKey);
      }
      if (!changed) return false; // no-op: doc AND mtime untouched
      const ns2: Record<string, unknown> = ns ?? (doc.little_coder = {});
      const sec2: Record<string, unknown> = sec ?? (ns2.security = {});
      sec2.prefixes = serializePrefixDoc({
        global: globalMap,
        repos: reposMap,
      });
      ns2.security = sec2;
      doc.little_coder = ns2;
    });
    return { ...result, changed };
  }

  pi.registerCommand("security", {
    description:
      "Unified security policy status: /security — effective python/typescript/dangerous sandbox scopes, command-prefix policies, and path policies with their sources ([session] marks /insecure-session and /sandbox-session overrides, which die on session shutdown); /security-path, /security-prefix, /security-python, /security-ts, /insecure-session set them",
    handler: async (_args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ): void => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const sessionId = sessionIdOf(ctx);
      const views = loadSecurityViews(cwd, sessionId);
      notify(
        `security policies (effective): ${sandboxStatusLine(cwd, sessionId)} | prefixes: ${prefixStatusLine(views)} | paths: ${pathStatusLine(views.pathView)}. ` +
          `[session] marks overrides set with /insecure-session (or /sandbox-session for the sandbox scopes) — this session only, never persisted, cleared on shutdown. ` +
          `Set: /security-path <path> <allow|deny|ask|default> [--global] · /security-prefix <prefix> <allow|deny|ask|default> [--global] · /security-python|/security-ts <allow|deny|ask> · /insecure-session [all <policy> | <path> <prefix> <python> <ts> | path <path> <policy|default> | prefix <prefix> <policy|default>].`,
      );
    },
  });

  pi.registerCommand("security-path", {
    description:
      "Per-path security policy: /security-path <path> <allow|deny|ask|default> [--global] — allow lifts all protected-path checks for exactly this path (info notify when a formerly hard-blocked write passes), deny hard-blocks, ask confirms (no UI → block), default removes the entry. Persists to the trusted repo's .pi/settings.json by default, else your global settings file; --global forces global. Bare /security-path = status.",
    handler: async (args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ): void => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const { tokens, global } = parseCommandArgs(args);
      if (tokens.length === 0) {
        const view = effectivePathPolicies(cwd, sessionIdOf(ctx));
        notify(
          `path policies: ${pathStatusLine(view)}. Set with /security-path <path> <allow|deny|ask|default> [--global] (the trusted repo's .pi/settings.json by default, else your global settings file; --global forces global); 'default' removes an entry.`,
        );
        return;
      }
      const usage =
        "Usage: /security-path <path> <allow|deny|ask|default> [--global]";
      const rawPath = tokens[0];
      const rawPolicy = tokens[1];
      const policy = parseSecurityPolicy(rawPolicy);
      const isDefault = rawPolicy === "default";
      if (tokens.length !== 2 || (!policy && !isDefault)) {
        notify(usage, "error");
        return;
      }
      const key = normalizePathPolicyKey(cwd, rawPath);
      if (!key) {
        notify(`cannot resolve path "${rawPath}" against ${cwd}`, "error");
        return;
      }
      const res = await updatePathPolicy(
        cwd,
        key,
        isDefault ? null : (policy as SecurityPolicy),
        global,
      );
      if (!res.ok) {
        notify(
          `failed to persist path policy: ${res.error ?? "unknown error"}`,
          "error",
        );
        return;
      }
      const where = res.toProject
        ? `this repo's .pi/settings.json (${res.path})`
        : `your global settings (${res.path})`;
      if (isDefault) {
        notify(
          res.changed
            ? `path policy for ${key} removed (saved to ${where} — stock behavior restored)`
            : `path policy for ${key} was not set (nothing to remove) — stock behavior already in effect`,
        );
      } else {
        notify(
          res.changed
            ? `path policy for ${key} = ${policy} (saved to ${where}, active now — /security-path ${key} default removes it)`
            : `path policy for ${key} is already ${policy} (unchanged)`,
        );
      }
    },
  });

  pi.registerCommand("security-prefix", {
    description:
      "Per-command-prefix security policy (the unified home of /allow, /deny and the retired bash_allow allowlist): /security-prefix <prefix> <allow|deny|ask|default> [--global] — deny hard-blocks matching commands (even via dangerous_tool), ask confirms, allow suppresses the destructive confirm, default removes the entry. Stored in your global settings file, scope = the current repo's key by default, the shared 'global' key with --global (honored in every repo). Bare /security-prefix = status.",
    handler: async (args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ): void => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const { tokens, global } = parseCommandArgs(args);
      if (tokens.length === 0) {
        const views = loadSecurityViews(cwd, sessionIdOf(ctx));
        notify(
          `prefix policies: ${prefixStatusLine(views)}. Set with /security-prefix <prefix> <allow|deny|ask|default> [--global] (your global settings file: the current repo's key by default, the shared "global" key with --global, honored in every repo); 'default' removes an entry. The security layer reads it immediately; the gate's session-cached allowlist refreshes with /allow --reload or at session start.`,
        );
        return;
      }
      const usage =
        "Usage: /security-prefix <prefix> <allow|deny|ask|default> [--global]";
      const rawPrefix = tokens[0];
      const rawPolicy = tokens[1];
      const policy = parseSecurityPolicy(rawPolicy);
      const isDefault = rawPolicy === "default";
      if (
        tokens.length !== 2 ||
        (!policy && !isDefault) ||
        (rawPrefix ?? "").trim() === ""
      ) {
        notify(usage, "error");
        return;
      }
      // The same word-boundary normalization /allow uses: one pair of
      // surrounding quotes stripped, internal whitespace collapsed,
      // trailing space forced ("make" → "make ": allows `make …`, not
      // `makefoo`).
      let s = (rawPrefix ?? "").trim().replace(/\s+/g, " ");
      let quotesStripped = false;
      if (
        s.length >= 2 &&
        (s[0] === '"' || s[0] === "'") &&
        s[s.length - 1] === s[0]
      ) {
        s = s.slice(1, -1).trim().replace(/\s+/g, " ");
        quotesStripped = true;
      }
      if (s.length === 0) {
        notify(usage, "error");
        return;
      }
      const prefix = s.endsWith(" ") ? s : `${s} `;
      const scopeWhere = global
        ? `the shared "global" scope (every repo)`
        : `this repo's scope ("${canonicalRepoKey(cwd)}")`;
      const res = await updatePrefixPolicy(
        cwd,
        prefix,
        isDefault ? null : (policy as SecurityPolicy),
        global,
      );
      if (!res.ok) {
        notify(
          `failed to persist prefix policy: ${res.error ?? "unknown error"}`,
          "error",
        );
        return;
      }
      if (isDefault) {
        // A fresh post-write read: env or other scopes may still cover
        // this prefix.
        const still = effectivePrefixPolicy(`${prefix}x`, cwd, null);
        const stillNote =
          still.policy === "allow"
            ? ` It is still allowed via ${policySourceLabel(still.source)}.`
            : "";
        notify(
          res.changed
            ? `prefix policy for "${prefix.trimEnd()}" removed (saved to ${res.path} — ${scopeWhere}; stock behavior restored for this prefix).${stillNote}`
            : `"${prefix.trimEnd()}" was not in ${scopeWhere} (nothing to remove).${stillNote}`,
        );
      } else {
        notify(
          res.changed
            ? `prefix policy for "${prefix.trimEnd()}" = ${policy} (saved to ${res.path} — ${scopeWhere}, active now — /security-prefix ${prefix.trimEnd()} default removes it)${quotesStripped ? " (surrounding quotes removed)" : ""}`
            : `prefix policy for "${prefix.trimEnd()}" is already ${policy} (unchanged)`,
        );
      }
    },
  });

  for (const [name, scope] of [
    ["security-python", "python"],
    ["security-ts", "typescript"],
  ] as const) {
    pi.registerCommand(name, {
      description: `Alias of /sandbox ${scope}: /${name} <allow|deny|ask> — the ${scope} sandbox policy (global settings only, identical to /sandbox ${scope}); a trusted repo's .pi/settings.json little_coder.sandbox.${scope} may override it, and LITTLE_CODER_SANDBOX_${scope.toUpperCase()} takes precedence over all. Bare /${name} = status.`,
      handler: async (args, ctx) => {
        const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
        const notify = (
          text: string,
          level: "info" | "warning" | "error" = "info",
        ): void => {
          if (ctx?.hasUI) ctx.ui.notify(text, level);
        };
        const parts = String(args ?? "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (parts.length === 0) {
          const { policy, source } = sandboxPolicyFor(
            cwd,
            sessionIdOf(ctx),
            scope,
          );
          notify(
            `sandbox ${scope} policy = ${policy} [${source}] (effective; precedence: session override > env LITTLE_CODER_SANDBOX_${scope.toUpperCase()} > trusted project > global > pkg > default "ask"). Set with /${name} <allow|deny|ask> (global settings only — identical to /sandbox ${scope}); /sandbox-session overrides this session only.`,
          );
          return;
        }
        const policy = parseSecurityPolicy(parts[0]);
        if (parts.length !== 1 || !policy) {
          notify(`Usage: /${name} <allow|deny|ask>`, "error");
          return;
        }
        let changed = false;
        const result = await updateGlobalSettings((doc) => {
          const nsRaw = doc.little_coder;
          const ns =
            nsRaw !== null && typeof nsRaw === "object" && !Array.isArray(nsRaw)
              ? (nsRaw as Record<string, unknown>)
              : null;
          const sbRaw = ns ? ns.sandbox : undefined;
          const sb =
            sbRaw !== null && typeof sbRaw === "object" && !Array.isArray(sbRaw)
              ? (sbRaw as Record<string, unknown>)
              : null;
          if (sb && sb[scope] === policy) return; // already correct
          const ns2: Record<string, unknown> = ns ?? (doc.little_coder = {});
          const sb2: Record<string, unknown> = sb ?? (ns2.sandbox = {});
          sb2[scope] = policy;
          ns2.sandbox = sb2;
          doc.little_coder = ns2;
          changed = true;
        });
        if (!result.ok) {
          notify(
            `failed to persist ${scope} policy: ${result.error ?? "unknown error"}`,
            "error",
          );
          return;
        }
        notify(
          changed
            ? `sandbox ${scope} policy = ${policy} (persisted to ${result.path}, active immediately — identical to /sandbox ${scope})`
            : `sandbox ${scope} policy is already ${policy} (unchanged)`,
        );
      },
    });
  }

  pi.registerCommand("insecure-session", {
    description:
      "Session-only security policies (never persisted; beat every other scope for this session; cleared on session shutdown): /insecure-session — status; /insecure-session all <allow|deny|ask> — one blanket policy for all four categories; /insecure-session <path> <prefix> <python> <ts> — four positional allow|deny|ask blanket values; /insecure-session path <path> <allow|deny|ask|default> — per-path entry; /insecure-session prefix <prefix> <allow|deny|ask|default> — per-prefix entry ('default' removes one). Blankets apply to EVERY check in the category; per-entry values beat the blanket (paths: the exact path; prefixes: longest match within the session set).",
    handler: async (args, ctx) => {
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ): void => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const cwd = cwdOf(ctx);
      const sessionId = sessionIdOf(ctx);
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (parts.length === 0) {
        if (!sessionId) {
          notify(
            "insecure-session: no session id on this context — nothing to show (stock policies in effect).",
          );
          return;
        }
        const o = readSecuritySessionOverrides(sessionId);
        const lines: string[] = [];
        for (const k of [
          "paths",
          "prefixes",
          "python",
          "typescript",
          "dangerous",
        ] as const) {
          const v = o?.[k];
          if (typeof v === "string") lines.push(`${k}=${v} [session]`);
          else if (isPlainObjectValue(v))
            for (const [entryKey, entryPolicy] of Object.entries(v))
              lines.push(`${k}: ${entryKey}=${entryPolicy} [session]`);
        }
        notify(
          `insecure-session (this session only, never persisted): ${
            lines.length > 0
              ? lines.join(", ")
              : "none — stock policies in effect"
          }. ` +
            `'all <policy>' and the four positional values set per-category blankets; 'path <path> <policy>' and 'prefix <prefix> <policy>' set per-entry values that beat the blanket ('default' removes one entry). /sandbox-session manages the sandbox scopes; session shutdown clears everything.`,
        );
        return;
      }
      if (!sessionId) {
        notify(
          "cannot set session overrides (no session id on this context)",
          "error",
        );
        return;
      }
      const usage =
        "Usage: /insecure-session — status; /insecure-session all <allow|deny|ask>; /insecure-session <path> <prefix> <python> <ts> (four allow|deny|ask blanket values); /insecure-session path <path> <allow|deny|ask|default>; /insecure-session prefix <prefix> <allow|deny|ask|default> (this session only; per-entry beats blanket)";
      // Per-entry session overrides: path <path> <policy|default> or
      // prefix <prefix> <policy|default>. Session-scoped, never persisted,
      // and (on top of every settings scope) beating the session blanket
      // for their exact path / longest-matching prefix.
      if (
        parts.length === 3 &&
        (parts[0] === "path" || parts[0] === "prefix")
      ) {
        const kind = parts[0] as "path" | "prefix";
        const raw = parts[1];
        const rawPolicy = parts[2];
        const policy = parseSecurityPolicy(rawPolicy);
        const isDefault = rawPolicy === "default";
        if (!raw || (!policy && !isDefault)) {
          notify(usage, "error");
          return;
        }
        let key: string;
        if (kind === "path") {
          // The single path keying rule shared with /security-path and the
          // H1 write-target extraction: ~-expand, cwd-resolve, normalize.
          const resolved = normalizePathPolicyKey(cwd, raw);
          if (!resolved) {
            notify(`cannot resolve path "${raw}" against ${cwd}`, "error");
            return;
          }
          key = resolved;
        } else {
          // The stored-prefix key rule: leading whitespace trimmed /
          // trimEnd (a trailing space — the word boundary — is preserved
          // by tokenization and matchPolicyPrefix's boundary semantics).
          key = raw.trim();
          if (key.length === 0) {
            notify(usage, "error");
            return;
          }
        }
        // Was this exact entry already set? (for the clean 'default' no-op)
        const existing =
          readSecuritySessionOverrides(sessionId)?.[
            kind === "path" ? "paths" : "prefixes"
          ];
        const hadEntry =
          isPlainObjectValue(existing) && typeof existing[key] === "string";
        const ok =
          kind === "path"
            ? writeSecuritySessionOverrides(sessionId, {
                paths: { [key]: isDefault ? null : (policy as SecurityPolicy) },
              })
            : writeSecuritySessionOverrides(sessionId, {
                prefixes: {
                  [key]: isDefault ? null : (policy as SecurityPolicy),
                },
              });
        if (!ok) {
          notify("failed to write the session override store", "error");
          return;
        }
        if (isDefault) {
          notify(
            hadEntry
              ? `${kind} override ${key} removed (this session only — stock/other-scope policies apply to it again)`
              : `${kind} override ${key} was not set (nothing to remove) — stock/other-scope policies already in effect`,
          );
        } else {
          notify(
            `${kind} override ${key} = ${policy} (this session only — per-entry values beat the session blanket; /insecure-session ${kind} ${raw} default removes it)`,
          );
        }
        return;
      }
      if (parts.length === 2 && parts[0] === "all") {
        const policy = parseSecurityPolicy(parts[1]);
        if (!policy) {
          notify(usage, "error");
          return;
        }
        const ok = writeSecuritySessionOverrides(sessionId, {
          paths: policy,
          prefixes: policy,
          python: policy,
          typescript: policy,
        });
        if (!ok) {
          notify("failed to write the session override store", "error");
          return;
        }
        notify(
          `insecure-session: all = ${policy} (this session only — paths, prefixes, python, typescript; blanket per category — per-entry overrides beat the blanket; cleared on session shutdown)`,
        );
        return;
      }
      if (parts.length === 4) {
        const [pathP, prefixP, pyP, tsP] = parts.map(parseSecurityPolicy);
        if (
          pathP === null ||
          prefixP === null ||
          pyP === null ||
          tsP === null
        ) {
          notify(usage, "error");
          return;
        }
        const ok = writeSecuritySessionOverrides(sessionId, {
          paths: pathP,
          prefixes: prefixP,
          python: pyP,
          typescript: tsP,
        });
        if (!ok) {
          notify("failed to write the session override store", "error");
          return;
        }
        notify(
          `insecure-session: paths=${pathP}, prefixes=${prefixP}, python=${pyP}, typescript=${tsP} (this session only; blanket per category — per-entry overrides beat the blanket; cleared on session shutdown)`,
        );
        return;
      }
      notify(usage, "error");
    },
  });

  // Session-scoped state dies with the session (idempotent — the
  // permission-gate handler clears the exact same things; a double sweep
  // is a no-op): the file-backed security session overrides
  // (/insecure-session, /sandbox-session) plus any gate-approval marker
  // leftovers.
  pi.on("session_shutdown", (_event, ctx: ExtensionContext) => {
    clearSecuritySessionOverrides(sessionIdOf(ctx));
    sweepSecurityApprovalDir();
  });
}
