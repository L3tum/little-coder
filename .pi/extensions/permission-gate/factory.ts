// Extension composition root for permission-gate. Implementation modules own
// policy, paths, allowlists, sessions, and dangerous execution; this file only
// wires pi commands/hooks and per-instance notification state.

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { playCue, readAudioCluesSettings } from "../_shared/audio-cues.ts";
import { awayDangerousNote, getAwayMode } from "../_shared/away-state.mjs";
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";
import { updateGlobalSettings } from "../_shared/little-coder-settings.mjs";
import {
  loadSecurityViews,
  type PrefixPolicyResult,
} from "../_shared/security-policy.mjs";
import {
  clearSecuritySessionOverrides,
  markGateApproval,
  readSecuritySessionOverrides,
  sweepSecurityApprovalDir,
  writeSecuritySessionOverrides,
} from "../_shared/security-session.mjs";
import {
  allowBashPrefix,
  clearBashAllowCache,
  consumeBashAllowMigrationFallbackNotice,
  currentBashAllow,
  denyBashPrefix,
  ensureBashAllowLoaded,
  formatPrefixList,
  getSafePrefixes,
  migrateBashAllowToSecurityPrefixes,
  splitGlobalFlag,
} from "./allowlist.ts";
import { registerDangerousTool } from "./dangerous.ts";
import {
  DANGEROUS_PROMPT_TITLE,
  DEFAULT_SANDBOX_POLICIES,
  SANDBOX_SCOPES,
  evaluateBashGated,
  getPermissionMode,
  parseSandboxPolicy,
  prefixPolicyForSources,
  resolveSandboxPoliciesDetailedCached,
  type SandboxScope,
} from "./policy.ts";
import {
  effectiveSandbox,
  markDangerousCall,
  sandboxStatusLine,
  sessionIdOf,
} from "./session.ts";
import {
  DEFAULT_CONFIG,
  POLICY_OPTIONS,
  getExternalWorkspaceAccess,
  loadConfig,
  saveConfig,
  type ExternalFilePolicy,
  type WorkspaceBoundaryConfig,
} from "./workspace.ts";

/**
 * Ring the attention bell (+ optional audio) for an interactive prompt —
 * the SAME audio-clues cue that fires for ask_user (which is on the
 * concurrency user-wait list), so a 'Command not on the allowlist — run it?' prompt
 * gets exactly the same notification as an ask_user question. Fails safe:
 * audio must never break the gate.
 */
function playAttentionCue(cwd: string, ctx: ExtensionContext): void {
  try {
    if (ctx.mode !== "tui") return;
    playCue("attention", readAudioCluesSettings(cwd), ctx);
  } catch (err) {
    console.debug(
      `[permission-gate] attention cue failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export default function (pi: ExtensionAPI) {
  let config: WorkspaceBoundaryConfig = { ...DEFAULT_CONFIG };
  let configLoadPromise: Promise<void> | null = null;
  // One-time "non-default sandbox policies" notice: at most one per session
  // (session_start resets it). Set only when a policy actually differs from
  // the defaults, so stock sessions stay quiet.
  let sandboxPoliciesNotified = false;
  // One-time "non-default security policies" notice (paths / prefix
  // policies / session blanket): at most one per session (session_start
  // resets it), fires when a non-default policy is actually active.
  let securityPoliciesNotified = false;

  // ── Session-scoped sandbox overrides (/sandbox-session) ──────────────
  // Per-session, NOT persisted to settings: for the session that set them
  // they sit ABOVE every other precedence level (env vars, trusted
  // project settings, global settings, defaults) and vanish with the
  // session. They live in the shared file-backed session store
  // (<agentDir>/security-session/<id>.json via security-session.mjs) so
  // /security and /insecure-session can show and manage the SAME values;
  // cleared on session_shutdown. A forked/resumed session has a
  // different id, so it inherits none of them.
  // (The old in-memory Map was replaced by the store — same semantics,
  // now visible to the security extension.)
  registerDangerousTool(pi);

  const ensureConfigLoaded = async () => {
    if (!configLoadPromise) {
      configLoadPromise = (async () => {
        config = await loadConfig();
      })();
    }
    await configLoadPromise;
  };

  const setExternalFilePolicy = async (policy: ExternalFilePolicy) => {
    config.externalFilePolicy = policy;
    await saveConfig(config);
  };

  pi.registerCommand("workspace-permissions", {
    description: "Show or set external file access policy (deny, ask, accept)",
    handler: async (args, ctx) => {
      await ensureConfigLoaded();
      // pi passes the raw argument STRING (not an array) — take the first
      // whitespace-separated token.
      const arg = (typeof args === "string" ? args : String(args ?? ""))
        .trim()
        .split(/\s+/)[0]
        ?.toLowerCase();
      if (arg === "deny" || arg === "ask" || arg === "accept") {
        await setExternalFilePolicy(arg);
        if (ctx.hasUI)
          ctx.ui.notify(`External file access policy set to '${arg}'.`, "info");
        return;
      }
      if (!ctx.hasUI) return;
      const choice = await ctx.ui.select(
        "External file access policy",
        POLICY_OPTIONS.map(
          (p) => `${p}${p === config.externalFilePolicy ? " (current)" : ""}`,
        ),
      );
      if (!choice) return;
      const selected = choice.split(" ")[0] as ExternalFilePolicy;
      await setExternalFilePolicy(selected);
      ctx.ui.notify(
        `External file access policy set to '${selected}'.`,
        "info",
      );
    },
  });

  pi.registerCommand("allow", {
    description:
      "Allow a bash command prefix (saves to your user settings.json; takes effect immediately). Scoped to the current repo by default — add --global to allow it in every repo. /allow --reload discards the session-cached allowlist without writing anything",
    handler: async (args, ctx) => {
      // Pure cache invalidation: a hand edit to a settings file takes effect
      // on the next tool call without a session restart and without any
      // write (no-op when nothing is cached).
      if ((args ?? "").trim() === "--reload") {
        clearBashAllowCache();
        if (ctx.hasUI) ctx.ui.notify("bash allowlist reloaded", "info");
        return;
      }
      const { command, global } = splitGlobalFlag(args);
      const where = global ? "globally (all repos)" : "for this repo";
      const res = await allowBashPrefix(command, ctx.cwd, global);
      if (!ctx.hasUI) return;
      if (!res.ok) {
        ctx.ui.notify(
          res.error === "empty"
            ? "Usage: /allow <command> [--global]  — e.g. /allow make test"
            : `/allow failed: ${res.error}`,
          "error",
        );
        return;
      }
      ctx.ui.notify(
        res.added
          ? `Allowed "${res.prefix.trim()}" ${where} (saved to ${res.path}, active now).${res.quotesStripped ? " (surrounding quotes removed)" : ""}`
          : `"${res.prefix.trim()}" is already allowed ${where}.`,
        "info",
      );
    },
  });

  pi.registerCommand("deny", {
    description:
      "Remove a bash command prefix from your allow list (built-in safe prefixes can't be removed). Scoped to the current repo by default — add --global to remove it from every repo. /deny --reload discards the session-cached allowlist without writing anything",
    handler: async (args, ctx) => {
      // Pure cache invalidation (see /allow --reload): no settings write.
      if ((args ?? "").trim() === "--reload") {
        clearBashAllowCache();
        if (ctx.hasUI) ctx.ui.notify("bash allowlist reloaded", "info");
        return;
      }
      const { command, global } = splitGlobalFlag(args);
      const where = global ? "globally (all repos)" : "for this repo";
      const listNoun = global ? "the global list" : "this repo's allow list";
      const res = await denyBashPrefix(command, ctx.cwd, global);
      if (!ctx.hasUI) return;
      if (!res.ok) {
        ctx.ui.notify(
          res.error === "empty"
            ? "Usage: /deny <command> [--global]  — e.g. /deny make test"
            : `/deny failed: ${res.error}`,
          "error",
        );
        return;
      }
      if (!res.removed) {
        const suffix = res.stillAllowedVia
          ? ` It is still allowed via ${res.stillAllowedVia}.`
          : "";
        ctx.ui.notify(
          `"${res.prefix.trim()}" was not in ${listNoun} (nothing to remove).${suffix}`,
          "info",
        );
        return;
      }
      if (res.stillAllowedVia) {
        ctx.ui.notify(
          `Removed "${res.prefix.trim()}" from ${listNoun}, but it is still allowed via ${res.stillAllowedVia} — /deny only edits your settings-file entries.`,
          "info",
        );
      } else {
        ctx.ui.notify(
          `Denied "${res.prefix.trim()}" ${where} (saved to ${res.path}, active now).`,
          "info",
        );
      }
    },
  });

  pi.registerCommand("sandbox", {
    description:
      "Sandbox policies for bash commands: /sandbox — show the effective policies; " +
      "/sandbox <python|typescript|dangerous> <allow|deny|ask> — set one (persists to the global " +
      "settings file; a trusted repo's .pi/settings.json `little_coder.sandbox` may override it; " +
      "LITTLE_CODER_SANDBOX_PYTHON/_TYPESCRIPT/_DANGEROUS env vars take precedence; " +
      "/sandbox-session sets a session-only override that beats all of these). " +
      "python/typescript gate the whitelisted python (python/python3/pytest) and TS " +
      "(tsc/jest + TS diagnostics) commands; dangerous gates everything else the " +
      "SAFE_PREFIXES allowlist does not pre-approve. allow = pre-approved, deny = block " +
      `with a dangerous_tool hint, ask = '${DANGEROUS_PROMPT_TITLE}' prompt (bell).`,
    handler: async (args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ) => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);

      if (parts.length === 0) {
        // Status view: effective policies + where each one comes from
        // (shared sandboxStatusLine — the single source of truth for this
        // line, also used by /sandbox-session).
        const sessionId = sessionIdOf(ctx);
        notify(
          `sandbox policies: ${sandboxStatusLine(cwd, sessionId)}. ` +
            `Set with /sandbox <python|typescript|dangerous> <allow|deny|ask> (persisted) ` +
            `or /sandbox-session <python|typescript|dangerous> <allow|deny|ask> (this session only).`,
        );
        return;
      }

      const [scope, value] = parts;
      const parsedScope = (SANDBOX_SCOPES as readonly string[]).includes(scope)
        ? (scope as SandboxScope)
        : null;
      const parsedPolicy = parseSandboxPolicy(value);
      if (parts.length !== 2 || !parsedScope || !parsedPolicy) {
        notify(
          "Usage: /sandbox — show policies; /sandbox <python|typescript|dangerous> <allow|deny|ask> — set a policy",
          "error",
        );
        return;
      }
      const result = await updateGlobalSettings((doc) => {
        const lc = doc.little_coder;
        if (!lc || typeof lc !== "object" || Array.isArray(lc))
          doc.little_coder = {};
        const nsDoc = doc.little_coder as Record<string, unknown>;
        const sandbox = nsDoc["sandbox"];
        if (!sandbox || typeof sandbox !== "object" || Array.isArray(sandbox))
          nsDoc["sandbox"] = {};
        (nsDoc["sandbox"] as Record<string, unknown>)[parsedScope] =
          parsedPolicy;
      });
      if (!result.ok) {
        notify(
          `failed to persist sandbox policy: ${result.error ?? "unknown error"}`,
          "error",
        );
        return;
      }
      notify(
        `sandbox ${parsedScope} policy = ${parsedPolicy} (persisted to ${result.path}, active immediately)`,
      );
    },
  });

  pi.registerCommand("sandbox-session", {
    description:
      "Session-scoped sandbox policies (this session only — stored in the " +
      "per-session override store, cleared on session end, never written to " +
      "settings files; they beat env vars/settings for this session): " +
      "/sandbox-session — show the effective policies + session overrides; " +
      "/sandbox-session <python|typescript|dangerous> <allow|deny|ask> — override " +
      "one scope for this session; /sandbox-session <python|typescript|dangerous> " +
      "default — remove the override (fall back to env/settings/default); " +
      "/sandbox-session reset — clear all session overrides.",
    handler: async (args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const sessionId = sessionIdOf(ctx);
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ) => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const overrides = sessionId
        ? readSecuritySessionOverrides(sessionId)
        : null;

      if (parts.length === 0) {
        // Status view: same effective-policies line as /sandbox (shared
        // sandboxStatusLine — session overrides show as [session] sources),
        // with an explicit note about what is session-scoped.
        const active = overrides
          ? SANDBOX_SCOPES.filter((s) => overrides[s] !== undefined)
          : [];
        const overrideNote =
          active.length > 0
            ? `session overrides active: ${active
                .map((s) => `${s}=${overrides![s]}`)
                .join(", ")}; `
            : "no session overrides — ";
        notify(
          `sandbox-session: ${overrideNote}effective policies: ` +
            `${sandboxStatusLine(cwd, sessionId)}. ` +
            `Session-scoped only (this session — never written to settings files); ` +
            `/sandbox-session reset clears them.`,
        );
        return;
      }

      if (parts.length === 1 && parts[0] === "reset") {
        if (!sessionId) {
          notify(
            "session overrides unavailable (no session id on this context) — nothing to reset",
          );
          return;
        }
        if (
          !writeSecuritySessionOverrides(sessionId, {
            python: null,
            typescript: null,
            dangerous: null,
          })
        ) {
          notify(
            "sandbox-session reset failed (could not write the session override store)",
            "error",
          );
          return;
        }
        notify("sandbox-session: all session overrides cleared (this session)");
        return;
      }

      const [scope, value] = parts;
      const parsedScope = (SANDBOX_SCOPES as readonly string[]).includes(scope)
        ? (scope as SandboxScope)
        : null;
      const usage =
        "Usage: /sandbox-session — show; /sandbox-session <python|typescript|dangerous> <allow|deny|ask|default> — set/clear for this session; /sandbox-session reset — clear all";
      if (parts.length !== 2 || !parsedScope) {
        notify(usage, "error");
        return;
      }
      if (!sessionId) {
        notify(
          "cannot set session-scoped overrides (no session id on this context) — use /sandbox to persist",
          "error",
        );
        return;
      }

      if (value === "default") {
        if (
          !writeSecuritySessionOverrides(sessionId, {
            [parsedScope]: null,
          })
        ) {
          notify(
            `sandbox-session ${parsedScope} default failed (could not write the session override store)`,
            "error",
          );
          return;
        }
        notify(
          `sandbox-session ${parsedScope} = default (override removed; falls back to env/settings/default)`,
        );
        return;
      }
      const parsedPolicy = parseSandboxPolicy(value);
      if (!parsedPolicy) {
        notify(usage, "error");
        return;
      }
      if (
        !writeSecuritySessionOverrides(sessionId, {
          [parsedScope]: parsedPolicy,
        })
      ) {
        notify(
          `sandbox-session ${parsedScope} set failed (could not write the session override store)`,
          "error",
        );
        return;
      }
      notify(
        `sandbox-session ${parsedScope} = ${parsedPolicy} (this session only — never written to settings files; /sandbox-session ${parsedScope} default to remove)`,
      );
    },
  });

  pi.on("session_shutdown", (_event, ctx: ExtensionContext) => {
    // Session-scoped state dies with the session: the (file-backed)
    // sandbox session overrides plus any gate-approval marker leftovers
    // (idempotent — the security extension sweeps the same things).
    const id = sessionIdOf(ctx);
    clearSecuritySessionOverrides(id);
    sweepSecurityApprovalDir();
  });

  pi.on("session_start", async (_event, ctx) => {
    await ensureConfigLoaded();
    const cwd = ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    // One-time bash_allow → security.prefixes migration BEFORE the
    // allowlist cache loads (see the migration block). A failed write
    // flips the session to the legacy read (fail-safe — no silently
    // dropped allows) and is noticed once in the tool_call handler.
    try {
      const outcome = await migrateBashAllowToSecurityPrefixes(cwd);
      if (
        outcome.failed.length > 0 &&
        ctx?.hasUI &&
        typeof ctx?.ui?.notify === "function"
      )
        ctx.ui.notify(
          `security prefix migration: ${outcome.failed.join(", ")} failed — keeping the legacy bash_allow allowlist for this session (no allows dropped)`,
          "warning",
        );
    } catch {
      /* the fail-safe fallback flag is set inside the migration itself */
    }
    // The settings-file allowlist is CACHED per session (keyed on the
    // canonical repo path, unbounded — see the cache comment at the top);
    // it re-reads on session_start,
    // after /allow|/deny, and after /allow --reload — a mid-session
    // settings.json edit applies on the next /allow|/deny, --reload, or
    // the next session (deliberate: keeps the one-time notice flags
    // stable).
    clearBashAllowCache();
    sandboxPoliciesNotified = false; // one notice per session
    securityPoliciesNotified = false; // one notice per session
    ensureBashAllowLoaded(cwd);
  });

  pi.on("tool_call", async (event, ctx: ExtensionContext) => {
    await ensureConfigLoaded();
    ensureBashAllowLoaded(ctx.cwd);
    const mode = getPermissionMode();
    // Single structural cast for the pi tool_call event (avoids repeated
    // `any` casts): toolName is always present on a tool_call; input/args
    // carry the tool's arguments (an object with command/path/file_path/…).
    const ev = event as {
      toolName: string;
      toolCallId?: string;
      input?: Record<string, unknown>;
      args?: Record<string, unknown>;
    };
    const toolName = ev.toolName;
    const input: Record<string, unknown> | undefined = ev.input ?? ev.args;
    const isBashTool = toolName === "bash" || toolName === "Bash";

    if (mode !== "accept-all") {
      // One-time transparency notices: they concern auto-approving shell
      // commands, so they fire only on bash tool calls while the gate is
      // active (in accept-all mode nothing is gated, and non-bash tools
      // never touch the allowlist — a notice would be noise).
      const state = currentBashAllow();
      // Project-scoped prefixes are active (the repo's own settings file
      // is auto-approving shell commands).
      if (isBashTool && state && state.projectPrefixes > 0 && !state.notified) {
        state.notified = true;
        if (ctx.hasUI)
          ctx.ui.notify(
            `bash allowlist: ${state.projectPrefixes} project-scoped prefix(es) active from .pi/settings.json: ${formatPrefixList(state.projectPrefixList)}`,
            "info",
          );
      }
      // Same, for repo-scoped prefixes the user saved via /allow in their
      // user settings file (explicit user action, but still worth a one-time
      // "this is auto-approving shell commands here" note). Own flag so both
      // notices can fire in a session that has both kinds active.
      if (
        isBashTool &&
        state &&
        state.repoPrefixes > 0 &&
        !state.repoNotified
      ) {
        state.repoNotified = true;
        if (ctx.hasUI)
          ctx.ui.notify(
            `bash allowlist: ${state.repoPrefixes} repo-scoped prefix(es) active for this repo (via /allow in your settings): ${formatPrefixList(state.repoPrefixList)}`,
            "info",
          );
      }

      // Effective sandbox policies differ from the defaults → one-time
      // transparency notice (same spirit as the allowlist notices above):
      // the session's shell gate is not the stock one (commonly a trusted
      // repo's .pi/settings.json tightening a language family). Uses the
      // EFFECTIVE policies — i.e. including /sandbox-session overrides:
      // a session-only non-default policy must be announced too (it used to
      // resolve without them and never produced the notice).
      const sandboxResolution = isBashTool
        ? effectiveSandbox(ctx.cwd, sessionIdOf(ctx))
        : null;
      if (isBashTool && sandboxResolution && !sandboxPoliciesNotified) {
        const nonDefault = SANDBOX_SCOPES.some(
          (s) => sandboxResolution.policies[s] !== DEFAULT_SANDBOX_POLICIES[s],
        );
        if (nonDefault) {
          sandboxPoliciesNotified = true;
          if (ctx.hasUI)
            ctx.ui.notify(
              `sandbox policies active (non-default): python=${sandboxResolution.policies.python}, typescript=${sandboxResolution.policies.typescript}, dangerous=${sandboxResolution.policies.dangerous} — /sandbox shows their sources; /sandbox <python|typescript|dangerous> <allow|deny|ask> changes one`,
              "info",
            );
        }
      }

      if (isBashTool) {
        const cmd = input?.command;
        if (typeof cmd === "string") {
          // A missing state here means ensureBashAllowLoaded produced no
          // entry; log it instead of failing silently.
          if (!state)
            console.error(
              "permission-gate: bash allowlist state missing (ensureBashAllowLoaded produced no entry) — falling back to builtins + env safe prefixes (repo-settings prefixes unavailable without state)",
            );
          // If state is unexpectedly missing, fall back to the builtins + env
          // safe-prefix union rather than an empty list — an empty list would
          // block even `git status`. Believed unreachable (ensureBashAllowLoaded
          // always installs an entry) but safe by construction.
          const sessionId = sessionIdOf(ctx);
          // ONE fresh read of the security policy sources for this decision
          // batch (prefix policies + path view): loadSecurityViews is
          // deliberately unmemoized, so reading it once per bash tool_call
          // bounds the hot-path I/O.
          const views = loadSecurityViews(ctx.cwd, sessionId);
          // Base allowlist = builtins ∪ env ∪ settings (cached per repo
          // key). On top of it, this session's prefix-policy "allow"
          // entries — the dangerous_tool prompt's "For this Session"
          // approval lands in the shared per-session store. Ordinary
          // session prefixes join this allowlist; exact-command approvals
          // stay out and are recognized by the exact policy match below.
          // Session scope beats every other scope for the session's
          // lifetime, so an approved command classifies safe here and runs
          // through the normal bash tool without re-prompting. One-way
          // merge — the cached allowlist is never mutated.
          const baseSafePrefixes = state?.safePrefixes ?? getSafePrefixes();
          const exactSessionPrefixes = views.prefixSources.exactPrefixes;
          const sessionAllowPrefixes = views.prefixSources.session
            ? [...views.prefixSources.session.entries]
                .filter(
                  ([prefix, policy]) =>
                    policy === "allow" && !exactSessionPrefixes?.has(prefix),
                )
                .map(([prefix]) => prefix)
            : [];
          const safePrefixes =
            sessionAllowPrefixes.length > 0
              ? [...baseSafePrefixes, ...sessionAllowPrefixes]
              : baseSafePrefixes;
          const prefixPolicyFor = (
            segment: string,
          ): PrefixPolicyResult | null =>
            prefixPolicyForSources(segment, views.prefixSources);
          // One-time transparency notice: active non-default security
          // policies (prefix deny/ask entries, path entries, session
          // blanket) — the security layer is not at stock defaults.
          if (!securityPoliciesNotified) {
            const active: string[] = [];
            const pp = views.prefixSources;
            // Session scope: per-entry overrides first (each is its own
            // line), then the blanket — both are session-scoped.
            if (pp.session) {
              for (const [prefix, policy] of pp.session.entries)
                active.push(`prefix "${prefix}" = ${policy} [session]`);
              if (pp.session.blanket)
                active.push(`prefixes=${pp.session.blanket} [session]`);
            }
            for (const [sourceName, scope] of [
              ["project", pp.project],
              ["repo", pp.repo],
              ["global", pp.global],
            ] as const) {
              if (!scope) continue;
              for (const [prefix, policy] of scope)
                if (policy !== "allow")
                  active.push(`prefix "${prefix}" = ${policy} [${sourceName}]`);
            }
            if (views.pathView.session)
              active.push(`paths=${views.pathView.session} [session]`);
            for (const [keyPath, policy] of views.pathView.sessionEntries)
              active.push(`path "${keyPath}" = ${policy} [session]`);
            for (const [keyPath, entry] of views.pathView.entries)
              active.push(
                `path "${keyPath}" = ${entry.policy} [${entry.source}]`,
              );
            if (active.length > 0) {
              securityPoliciesNotified = true;
              if (ctx.hasUI)
                ctx.ui.notify(
                  `security policies active: ${active.slice(0, 4).join(", ")}${active.length > 4 ? `, and ${active.length - 4} more` : ""} — /security shows their sources`,
                  "info",
                );
            }
          }
          // One-time notice: the bash_allow migration write failed and this
          // session is reading the legacy key (fail-safe fallback).
          if (consumeBashAllowMigrationFallbackNotice() && ctx.hasUI)
            ctx.ui.notify(
              "security prefix migration failed — the legacy bash_allow allowlist is in effect for this session (no allows dropped)",
              "warning",
            );
          // Re-resolved per call (freshness-keyed memo, see
          // resolveSandboxPoliciesDetailedCached — lstat-only until a
          // settings/trust file or sandbox env var actually changes): a
          // /sandbox edit or settings change applies on the very next
          // command, with no session reload. Session-scoped overrides
          // (/sandbox-session) apply likewise — fresh store read per call.
          // Reuses the single resolution computed for the notice above.
          const policies =
            sandboxResolution?.policies ??
            resolveSandboxPoliciesDetailedCached(ctx.cwd).policies;
          const decision = evaluateBashGated(
            cmd,
            safePrefixes,
            policies,
            ctx.cwd,
            prefixPolicyFor,
          );
          // Every dangerous-scope outcome flags the session (whatever the
          // outcome — approved, auto-allowed, denied). An `ask`/`block`
          // decision carrying scope "dangerous" is exactly the catch-all
          // classification (or an explicit prefix ask/deny, which reports
          // the same scope); the auto-allow rides the
          // dangerousAutoAllow flag on the allow decision.
          const markDangerous = (
            decisionLabel: "approved" | "auto-allowed" | "denied",
          ) => markDangerousCall(sessionId, cmd, decisionLabel);
          if (decision.kind === "allow") {
            // The /tmp exception auto-approves ordinary bash calls, but it
            // must not become a pre-approval in manual permission mode.
            if (mode === "manual" && decision.tmpDeleteAutoAllow) {
              markDangerous("denied");
              return {
                block: true,
                reason: "manual permission mode: bash command not pre-approved",
              };
            }
            if (decision.dangerousAutoAllow) markDangerous("auto-allowed");
          } else if (mode === "manual") {
            // manual = no auto-execution and no auto-prompt: anything not
            // pre-approved is blocked outright (policies may tighten, but
            // never loosen, the gate).
            if (decision.scope === "dangerous") markDangerous("denied");
            return {
              block: true,
              reason: "manual permission mode: bash command not pre-approved",
            };
          } else if (decision.kind === "block") {
            if (decision.scope === "dangerous") markDangerous("denied");
            return { block: true, reason: decision.reason };
          } else if (decision.kind === "ask") {
            if (!ctx.hasUI) {
              if (decision.scope === "dangerous") markDangerous("denied");
              return {
                block: true,
                reason: `${decision.reason} (sandbox policy 'ask' but no UI available to confirm)`,
              };
            }
            // /away: this `ask` decision demands a confirmation nobody can
            // answer, so the prompt never opens — both modes block. (pass
            // mode is not a loophole here: an `ask` decision means the
            // governing policy is NOT allow — `allow` auto-approved upstream
            // and never reaches a prompt; a prefix pinned to ask stays
            // refused precisely because it demanded the impossible ask.)
            const awayMode = getAwayMode(sessionId);
            if (awayMode !== null) {
              if (decision.scope === "dangerous") markDangerous("denied");
              return {
                block: true,
                reason: awayDangerousNote({ mode: awayMode }),
              };
            }
            // Ring the bell + optional audio exactly like ask_user does
            // (the same audio-clues attention cue), so the prompt gets the
            // user's attention.
            playAttentionCue(ctx.cwd, ctx);
            // Publish that THIS call is now blocked on a human (the
            // human-wait marker, keyed by the in-flight toolCallId): the
            // tool-timeout extension re-arms its wall-clock timer on top of
            // it, and the concurrency extension releases the session slot
            // for the duration — the same user-wait treatment as ask_user.
            // ALWAYS cleared in the finally: a rejected/cancelled prompt
            // must never leave a stale wait behind.
            const waitId =
              typeof ev.toolCallId === "string" && ev.toolCallId !== ""
                ? ev.toolCallId
                : `bash-gate-${Date.now()}`;
            beginHumanWait(waitId);
            let approved: boolean;
            try {
              // The body is the command alone (the ask prompt's language
              // is unified with dangerous_tool's — one approval language).
              approved = await ctx.ui.confirm(
                DANGEROUS_PROMPT_TITLE,
                `$ ${cmd}`,
              );
            } catch {
              approved = false; // a cancelled/rejected confirm fails closed
            } finally {
              endHumanWait(waitId);
            }
            if (!approved) {
              if (decision.scope === "dangerous") markDangerous("denied");
              return {
                block: true,
                reason: `user denied execution — ${decision.reason}`,
              };
            }
            if (decision.scope === "dangerous") markDangerous("approved");
            // Record the approval for THIS exact call: the security
            // extension consumes the marker (same unique toolCallId) to
            // suppress the destructive-pattern double-prompt. Fail-safe —
            // a failure only forfeits the suppression (the confirm still
            // fires; strictly safer).
            try {
              if (typeof ev.toolCallId === "string" && ev.toolCallId !== "")
                markGateApproval(ev.toolCallId);
            } catch {
              /* fail-safe */
            }
            return undefined;
          }
        }
      }
    }

    const external = getExternalWorkspaceAccess(toolName, input, ctx.cwd);
    if (!external || config.externalFilePolicy === "accept") return;

    const reasonBase = `external file access outside workspace: ${external.summary}`;
    if (config.externalFilePolicy === "deny") {
      return { block: true, reason: reasonBase };
    }
    // This confirmation belongs to the permission gate, but it is outside
    // its bash decision path. /away must suppress it too: pass/disable do
    // not turn an external-file 'ask' policy into an allow.
    const awayMode = getAwayMode(sessionIdOf(ctx));
    if (awayMode !== null) {
      return {
        block: true,
        reason: awayDangerousNote({ mode: awayMode }),
      };
    }
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `${reasonBase} (policy=ask but no UI available)`,
      };
    }

    const allowed = await ctx.ui.confirm(
      "Allow external file access?",
      [
        `${toolName} wants to access a path outside the current workspace.`,
        "",
        `Target: ${external.summary}`,
        `Workspace: ${ctx.cwd}`,
        "",
        "Use /workspace-permissions deny|ask|accept to change this policy.",
      ].join("\n"),
    );
    if (!allowed) {
      return {
        block: true,
        reason: `external file access denied by user: ${external.summary}`,
      };
    }
  });
}
