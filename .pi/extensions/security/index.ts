// Source: https://github.com/michalvavra/agents/blob/main/agents/pi/extensions/security.ts
// Integrated for little-coder; keep this source marker for future updates.
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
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
// Shared security-policy resolution (little_coder.security.*): the
// per-prefix policies (the unified home of the old bash_allow allowlist)
// and the per-path policies consulted by the shell-write (H1) block and
// the write/edit/delete checks.
import {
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
    { pattern: /(^|\/)node_modules\//, desc: "node_modules" },
    { pattern: /^\.git\/|\/\.git\//, desc: "git directory" },
    { pattern: /\.pem$|\.key$/, desc: "private key file" },
    {
      pattern: /(^|\/)id_rsa$|(^|\/)id_ed25519$|(^|\/)id_ecdsa$/,
      desc: "SSH key",
    },
    { pattern: /(^|\/)\.ssh\//, desc: ".ssh directory" },
    { pattern: /(^|\/)secrets?\.(json|ya?ml|toml)$/i, desc: "secrets file" },
    { pattern: /(^|\/)credentials/i, desc: "credentials file" },
  ];

  const softProtectedPaths = [
    { pattern: /package-lock\.json$/, desc: "package-lock.json" },
    { pattern: /yarn\.lock$/, desc: "yarn.lock" },
    { pattern: /pnpm-lock\.yaml$/, desc: "pnpm-lock.yaml" },
  ];

  // Expanded character class: also exclude quotes, backtick, and $ to prevent
  // quoting bypasses like: echo x > '.env'  or  echo x > "$HOME/.env"
  const PROTECTED_CHAR = String.raw`[^\s;&|<>'"` + "`$]";
  const protectedShellPath = String.raw`(?:\.\/)?(?:${PROTECTED_CHAR}*\/)?(?:\.env(?:\.(?!example\b)${PROTECTED_CHAR}+)?|\.dev\.vars(?:\.${PROTECTED_CHAR}+)?|${PROTECTED_CHAR}+\.(?:pem|key))`;
  // Each pattern is ONE String.raw template: String.raw only raws the
  // literal it directly precedes; the old multi-template concatenation
  // left trailing templates COOKED (\. became a wildcard dot,
  // matching `> environment`; \b became a
  // backspace byte).
  // The write TARGET captured by the H1 regexes below (group 1) is used
  // to consult the per-path policy for the exact target.
  const PROTECTED_WRITE_TARGET = String.raw`(?:${protectedShellPath}|["']\.env\b${PROTECTED_CHAR}*["']|["']${PROTECTED_CHAR}+\.(?:pem|key)["'])`;
  const dangerousBashWrites = [
    // redirect: > file, >> file, 1> file, 2> file, &> file, tee file
    new RegExp(
      String.raw`(?:>|>>|1>|2>|&>|tee\s+(?:-[a-zA-Z]+\s+)*)\s*(${PROTECTED_WRITE_TARGET})`,
    ),
    // cp/mv: last argument (or destination before flags)
    new RegExp(
      String.raw`\b(?:cp|mv)\b[^;&|]*\s(${PROTECTED_WRITE_TARGET})(?:\s|$)`,
    ),
    // cat: cat content > file
    new RegExp(
      String.raw`\bcat\b[^;&|]*(?:>|>>)\s*(${PROTECTED_WRITE_TARGET})`,
    ),
  ];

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

  /**
   * The single human checkpoint used by EVERY confirm in this extension:
   * the attention cue first (TUI only, never throws), then the confirm
   * wrapped in a beginHumanWait/endHumanWait bracket (try/finally) so the
   * in-flight tool call counts as "blocked on a human" for exactly the
   * duration of the prompt. Fail-closed: a thrown or cancelled confirm
   * resolves to false (the caller then blocks).
   */
  async function askHuman(
    ctx: ExtensionContext,
    toolCallId: string | null,
    title: string,
    message: string,
  ): Promise<boolean> {
    playAttentionCue(cwdOf(ctx), ctx);
    const waitId = toolCallId ?? `security-${Date.now()}`;
    beginHumanWait(waitId);
    let ok = false;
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
   * Extract the write TARGET from an H1 capture group: strip ONE pair of
   * surrounding quotes, then run it through the single path-policy key
   * rule (normalizePathPolicyKey: ~-expand, cwd-resolve, normalize).
   * null on any failure — the caller then keeps the UNCONDITIONAL block
   * (never loosen on a parse failure).
   */
  function extractWriteTarget(
    rawTarget: string | undefined,
    cwd: string,
  ): string | null {
    if (typeof rawTarget !== "string" || rawTarget.length === 0) return null;
    let t = rawTarget;
    if (
      t.length >= 2 &&
      (t[0] === '"' || t[0] === "'") &&
      t[t.length - 1] === t[0]
    ) {
      t = t.slice(1, -1);
    }
    if (t.length === 0) return null;
    return normalizePathPolicyKey(cwd, t); // null on failure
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
   *  per-entry override ("prefix" = policy [session]). */
  const prefixStatusLine = (views: SecurityViews): string => {
    const parts: string[] = [];
    const pp = views.prefixSources;
    if (pp.session) {
      if (pp.session.blanket)
        parts.push(`session=${pp.session.blanket} [session]`);
      for (const [prefix, policy] of pp.session.entries)
        parts.push(`"${prefix}" = ${policy} [session]`);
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
   *     "Dangerous Command, Execute?" already covered this exact command).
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
   *     "Dangerous Command, Execute?" prompt inside execute() is the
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
            reason: `security prefix policy 'ask' (source: ${prefix.source}) denied by user`,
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
          for (const pattern of dangerousBashWrites) {
            if (new RegExp(pattern.source, "g").test(inner)) return true;
          }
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
        // Carve-out: the `dangerous` SCOPE is the user's explicit "let
        // dangerous commands run" switch. When it is `allow` AND the command is
        // a provably `/tmp`-scoped delete (an rm/find whose every path is under
        // /tmp — see _shared/tmp-delete), the always-confirm stands down: the
        // scope owner has opted in and the blast radius is /tmp. Every other
        // destructive command, and every /tmp delete under ask/deny, still
        // confirms exactly as before.
        const relaxTmpDelete =
          sandboxPolicyFor(cwd, sessionId, "dangerous").policy === "allow" &&
          isPureTmpDeletion(command);
        for (const { pattern, desc } of dangerousCommands) {
          if (pattern.test(command)) {
            // A find only confirms when it truly runs something destructive.
            if (desc.startsWith("find") && !findIsDestructive(command))
              continue;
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
            if (!ok) return { block: true, reason: `Blocked ${desc} by user` };
            break;
          }
        }
      }
      // gateApproved or prefix 'allow' → one explicit approval/allow is
      // one intent: no destructive confirm on top of it.
    }

    // EVERY match of every pattern is checked, not just the first: a
    // per-path 'allow' on one write target must never weaken the check on
    // a second protected write in the same command (`echo a > .env &&
    // echo b > key.pem` with .env allowed still blocks on key.pem). A
    // fresh /g clone per check keeps RegExp exec state from leaking
    // between tool calls (the stored patterns are non-global).
    for (const pattern of dangerousBashWrites) {
      const re = new RegExp(pattern.source, "g");
      let m = re.exec(command);
      while (m) {
        const target = extractWriteTarget(m[1], cwd);
        const policy = target ? pathPolicyFor(target, views.pathView) : null;
        if (policy === "allow") {
          // An explicit allow lifts the previously unconditional block
          // for THIS target — name the path once (visibility, not
          // silence), then check any remaining write targets.
          if (ctx.hasUI)
            ctx.ui.notify(
              `Allowed ${toolName} write to ${target} (security policy 'allow')`,
              "info",
            );
          m = re.exec(command);
          continue;
        }
        if (policy === "deny") {
          return {
            block: true,
            reason: `security path policy 'deny' for ${target}`,
          };
        }
        if (policy === "ask") {
          // The gate's explicit approval of THIS exact command (same
          // unique toolCallId) covers every write in it.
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
                reason: `user blocked ${toolName} write to ${target} (security policy 'ask')`,
              };
          }
          m = re.exec(command);
          continue;
        }
        // 'none' (or target extraction failed): today's unconditional
        // block — one un-allowed write target blocks the whole command.
        if (ctx.hasUI)
          ctx.ui.notify(
            `Blocked ${toolName} write to protected path`,
            "warning",
          );
        return {
          block: true,
          reason: "Bash command writes to protected path",
        };
      }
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
      const filePath = path.normalize(rawPath);
      const cwd = cwdOf(ctx);
      const sessionId = sessionIdOf(ctx);
      const toolCallId = toolCallIdOf(event);
      // Per-path policy for THIS EXACT path (shared keying rule:
      // ~-expanded, cwd-resolved, normalized — the same key /security-path
      // stores and the H1 shell-write extraction produces). One fresh
      // read: policy edits apply immediately.
      const pathView = effectivePathPolicies(cwd, sessionId);
      const policyKey = normalizePathPolicyKey(cwd, filePath);
      const policy = policyKey ? pathPolicyFor(policyKey, pathView) : null;

      if (policy === "allow") {
        // An explicit 'allow' lifts the hard block (and the soft confirm)
        // for exactly this path. When a formerly hard-blocked write
        // passes, name the path once (visibility, not silence).
        if (ctx.hasUI) {
          const hard = protectedPaths.find((p) => p.pattern.test(filePath));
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
            reason: `User blocked ${verb} to ${filePath} (security policy 'ask')`,
          };
        return undefined;
      }

      // policy 'none' → today's hardcoded behavior:
      for (const { pattern, desc } of protectedPaths) {
        if (pattern.test(filePath)) {
          if (ctx.hasUI)
            ctx.ui.notify(`Blocked ${verb} to ${desc}: ${filePath}`, "warning");
          return { block: true, reason: `Protected path: ${desc}` };
        }
      }
      for (const { pattern, desc } of softProtectedPaths) {
        if (pattern.test(filePath)) {
          if (!ctx.hasUI)
            return { block: true, reason: `Protected path (no UI): ${desc}` };
          const ok = await askHuman(
            ctx,
            toolCallId,
            `${confirmTitle} ${desc}`,
            `Are you sure you want to ${verb === "delete" ? "delete" : "modify"} ${filePath}?`,
          );
          if (!ok)
            return { block: true, reason: `User blocked ${verb} to ${desc}` };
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
    let toProject = false;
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
