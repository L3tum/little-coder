/**
 * Postinstall: apply little-coder's runtime patches to third-party packages
 * under node_modules — exact-text replacements, idempotent, and reported
 * (never fatal to postinstall) when upstream text has changed.
 *
 * This file started as a single plannotator notification patch and has grown
 * into the project's patch series; it now carries:
 *   - tsc type stubs for generated provider files (FILE_STUBS)
 *   - plannotator command shims + planning prompt tweaks
 *   - pi-vcc compaction guards / resume resilience
 *   - pi-ai error classification
 *   - pi bundle (version-hashed chunk, resolved by resolvePiBundleChunk):
 *     prompt preflight queueing/cancel + session-store payload pruning
 *
 * On every `npm install` (postinstall) all patches re-verify against the
 * installed upstream text; a changed package is skipped + warned, never
 * patched blindly.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// File-stub patches: replace entire file contents (no oldText matching needed).
// These fix .ts source files shipped in node_modules that have missing dev deps,
// causing tsc errors. TypeScript's skipLibCheck only applies to .d.ts files.
const FILE_STUBS = [
  {
    name: "tsc stub: claude-agent-sdk (missing @anthropic-ai/claude-agent-sdk types)",
    path: [
      "node_modules",
      "@plannotator",
      "pi-extension",
      "generated",
      "ai",
      "providers",
      "claude-agent-sdk.ts",
    ],
    content: `export const query = {} as any;\nexport const ClaudeAgentSDK = {} as any;\nexport default {} as any;\n`,
  },
  {
    name: "tsc stub: opencode-sdk (missing @opencode-ai/sdk types)",
    path: [
      "node_modules",
      "@plannotator",
      "pi-extension",
      "generated",
      "ai",
      "providers",
      "opencode-sdk.ts",
    ],
    content: `export const OpencodeClient = {} as any;\nexport default {} as any;\n`,
  },
  {
    name: "tsc stub: html-to-markdown (missing turndown types)",
    path: [
      "node_modules",
      "@plannotator",
      "pi-extension",
      "generated",
      "html-to-markdown.ts",
    ],
    content: `export const TurndownService = class {} as any;\nexport const htmlToMarkdown = function () {} as any;\nexport default {} as any;\n`,
  },
];

/**
 * Resolve the pi-coding-agent BUNDLE chunk that contains the runtime
 * (AgentSession + InteractiveMode). The `pi` bin is `dist/bundle/cli.js`,
 * which imports a version-hashed `dist/bundle/chunks/chunk-<HASH>.js`; the
 * loose `dist/core/*.js` / `dist/modes/interactive/*.js` files are NOT the
 * TUI runtime (and can diverge from the chunk build). Patching them would be
 * dead code for the interactive mode.
 *
 * Returns the chunk path, or null when the package layout or the chunk shape
 * has changed (the caller skips those patches with a warning). The anchor is
 * a stable, characteristic code span of AgentSession (not a comment — the
 * bundled build strips comments).
 */
export function resolvePiBundleChunk(root) {
  const chunksDir = join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "chunks",
  );
  if (!existsSync(chunksDir)) return null;
  // NOTE: the anchor must survive ALL of this patcher's chunk patches (the
  // resolver re-runs on every postinstall, including already-patched trees —
  // it must keep finding the chunk, or re-runs would skip every chunk patch).
  const ANCHOR =
    'new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.")';
  let found = null;
  for (const name of readdirSync(chunksDir)) {
    if (!name.endsWith(".js")) continue;
    const file = join(chunksDir, name);
    try {
      if (readFileSync(file, "utf8").includes(ANCHOR)) {
        // Ambiguous (chunk split across files) → treat as "not found" so
        // patches are skipped + reported instead of patching the wrong file.
        if (found) return null;
        found = file;
      }
    } catch {
      // unreadable entry — ignore
    }
  }
  return found;
}

// Memo per root: the chunk is the same file for every chunk patch.
const piBundleChunkCache = new Map(); // root → string | null

/**
 * Patch-entry `resolvePath(root)` → absolute file path, or null to skip.
 * Used for the bundle-chunk patches (hashed chunk filename).
 */
function resolvePiBundleChunkFor(root) {
  if (!piBundleChunkCache.has(root)) {
    piBundleChunkCache.set(root, resolvePiBundleChunk(root));
  }
  return piBundleChunkCache.get(root);
}

export const PATCHES = [
  {
    name: "plannotator /plan canonical command shim",
    path: ["node_modules", "@plannotator", "pi-extension", "index.ts"],
    oldText: `\tpi.registerCommand("plannotator-plan-mode", {\n\t\tdescription: "Toggle plannotator planning mode",\n\t\thandler: async (_args, ctx) => {\n\t\t\tawait togglePlanMode(ctx);\n\t\t},\n\t});`,
    newText: `\tconst planCommandHandler = async (_args: string, ctx: ExtensionContext): Promise<void> => {\n\t\tawait togglePlanMode(ctx);\n\t};\n\n\tpi.registerCommand("plan", {\n\t\tdescription: "Toggle planning mode",\n\t\thandler: planCommandHandler,\n\t});\n\n\tpi.registerCommand("plannotator-plan-mode", {\n\t\tdescription: "Toggle plannotator planning mode",\n\t\thandler: planCommandHandler,\n\t});`,
  },
  {
    name: "plannotator planning prompt guidance",
    path: ["node_modules", "@plannotator", "pi-extension", "plannotator.json"],
    oldText: `Do not run destructive commands (rm, git push, npm install, etc.) — focus on reading and exploring the codebase. Web fetching is fine.`,
    newText: `Available tools include code_search, lsp, findRead, read, bash, grep, find, ls, websearch, webfetch, EvidenceAdd, ask_user, write (markdown only), edit (markdown only), \${PLAN_SUBMIT_TOOL}\\n\\nDo not run destructive commands (rm, git push, npm install, etc.) — focus on reading and exploring the codebase. Use websearch/webfetch for external package, API, library, compatibility, or tool-choice research.`,
    // Marker for the migrated text (the "drop missing code_search" patch
    // below rewrote this line) — keeps postinstall idempotent on installs
    // that already have the final text.
    alreadyAppliedText: [
      "Available tools include lsp, findRead, read, bash, grep, find, ls,",
    ],
  },
  {
    name: "plannotator planning prompt guidance (drop missing code_search)",
    path: ["node_modules", "@plannotator", "pi-extension", "plannotator.json"],
    oldText: `Available tools include code_search, lsp, findRead, read, bash, grep, find, ls,`,
    newText: `Available tools include lsp, findRead, read, bash, grep, find, ls,`,
  },
  {
    name: "plannotator planning prompt guidance (literal submit tool name)",
    path: ["node_modules", "@plannotator", "pi-extension", "plannotator.json"],
    // 0.27.x renderTemplate only interpolates buildPromptVariables keys
    // (planFilePath, phase, todo counters) — ${PLAN_SUBMIT_TOOL} rendered as
    // an empty string and produced an "unknown template variables" warning.
    // Use the literal tool name instead.
    oldText: `edit (markdown only), \${PLAN_SUBMIT_TOOL}\\n\\nDo not run destructive commands`,
    newText: `edit (markdown only), plannotator_submit_plan\\n\\nDo not run destructive commands`,
  },
  {
    name: "plannotator planning workflow tool order",
    path: ["node_modules", "@plannotator", "pi-extension", "plannotator.json"],
    oldText: `1. **Explore** — Use the available reading, searching, and command tools to understand the codebase. Actively search for existing functions, utilities, and patterns that can be reused — avoid proposing new code when suitable implementations already exist.\\n2. **Update the plan file** — After each discovery, immediately capture what you learned in the plan. Don't wait until the end. Use the available file tools to create the initial draft and make targeted updates.\\n3. **Ask the user** — When you hit an ambiguity or decision you can't resolve from code alone, ask. Then go back to step 1.`,
    newText: `1. **Explore** — Prefer code_search for symbols/relationships/semantic search, then lsp for definitions/references/types/diagnostics, then bounded findRead, then targeted read. Avoid broad grep/find/read sweeps unless code-aware tools cannot answer the question. Actively search for existing functions, utilities, and patterns that can be reused — avoid proposing new code when suitable implementations already exist.\\n2. **Research and record evidence** — Use EvidenceAdd for any factual claim the final plan will cite. Use websearch/webfetch for external package, API, library, compatibility, or tool-choice research. Do not rely on memory for external facts that affect the plan.\\n3. **Update the plan file** — After each discovery, immediately capture what you learned in the plan. Don't wait until the end. Use write for the initial draft, then edit for all subsequent updates.\\n4. **Ask the user** — After code/web research, use ask_user for unresolved user decisions when available; otherwise ask plain end-of-turn questions. Then go back to step 1.`,
    // Marker for the migrated text (the "drop missing code_search" patch
    // below rewrote step 1) — keeps postinstall idempotent on installs that
    // already have the final text.
    alreadyAppliedText: [
      "Prefer lsp for definitions/references/types/diagnostics, then bounded findRead",
    ],
  },
  {
    name: "plannotator planning workflow tool order (drop missing code_search)",
    path: ["node_modules", "@plannotator", "pi-extension", "plannotator.json"],
    oldText: `Prefer code_search for symbols/relationships/semantic search, then lsp for definitions/references/types/diagnostics, then bounded findRead, then targeted read.`,
    newText: `Prefer lsp for definitions/references/types/diagnostics, then bounded findRead, then targeted read.`,
  },
  {
    name: "plannotator planning ask_user guidance",
    path: ["node_modules", "@plannotator", "pi-extension", "plannotator.json"],
    oldText: `### Asking Good Questions\\n\\n- Never ask what you could find out by reading the code.\\n- Batch related questions together.\\n- Focus on things only the user can answer: requirements, preferences, tradeoffs, edge-case priorities.\\n- Scale depth to the task — a vague feature request needs many rounds; a focused bug fix may need one or none.`,
    newText: `### Asking Good Questions\\n\\n- Never ask what you could find out by reading the code or researching relevant external sources.\\n- Prefer ask_user for unresolved decisions when it is available; fallback to clear plain-text end-of-turn questions if not.\\n- Batch related questions together and include enough context for the user to answer.\\n- Focus on things only the user can answer: requirements, preferences, tradeoffs, edge-case priorities.\\n- Scale depth to the task — a vague feature request needs many rounds; a focused bug fix may need one or none.`,
  },
  {
    name: "plannotator browser URL notification",
    path: [
      "node_modules",
      "@plannotator",
      "pi-extension",
      "plannotator-browser.ts",
    ],
    oldText: `async function openBrowserForServer(serverUrl: string, ctx: ExtensionContext): Promise<void> {\n\tconst browserResult = await openBrowser(serverUrl);\n\tif (isRemoteSession()) {\n\t\tctx.ui.notify(\`[Plannotator] \${serverUrl}\`, "info");\n\t} else if (!browserResult.opened) {\n\t\tctx.ui.notify(\`Open this URL to review: \${serverUrl}\`, "info");\n\t}\n}`,
    newText: `async function openBrowserForServer(serverUrl: string, ctx: ExtensionContext): Promise<void> {\n\tctx.ui.notify(\`Plannotator listening at: \${serverUrl}\`, "info");\n\tconst browserResult = await openBrowser(serverUrl);\n\tif (!browserResult.opened) {\n\t\tctx.ui.notify(\`Open this URL to review: \${serverUrl}\`, "info");\n\t}\n}`,
  },
  {
    name: "pi-inspect clearer group labels",
    path: ["node_modules", "pi-inspect", "public", "app.js"],
    oldText: `const KIND_LABEL = { context: 'Context', tool: 'Tools', command: 'Commands', prompt: 'Prompts', skill: 'Skills' };`,
    newText: `const KIND_LABEL = { context: 'Prompt/context sent to model', tool: 'Tool definitions (provider schemas)', command: 'Commands', prompt: 'Prompts', skill: 'Skills' };`,
  },
  {
    name: "pi-inspect structured and provider context rows",
    path: ["node_modules", "pi-inspect", "public", "app.js"],
    oldText:
      String.raw`  if (s.systemPrompt) {
    for (const part of splitSystemPrompt(s.systemPrompt, s.cwd)) {
      items.push({
        kind: 'context',
        id: ` +
      "`context:${part.id}`" +
      String.raw`,
        name: part.name,
        source: ` +
      "`${part.text.length} chars`" +
      String.raw`,
        description: part.text.slice(0, 240).replace(/\s+/g, ' '),
        chars: part.text.length,
        path: part.path ?? null,
        raw: { systemPrompt: part.text, path: part.path ?? null },
      });
    }
  }
  return items;`,
    newText:
      String.raw`  if (s.systemPrompt) {
    for (const part of splitSystemPrompt(s.systemPrompt, s.cwd)) {
      items.push({
        kind: 'context',
        id: ` +
      "`context:${part.id}`" +
      String.raw`,
        name: part.name,
        source: ` +
      "`${part.text.length} chars`" +
      String.raw`,
        description: part.text.slice(0, 240).replace(/\s+/g, ' '),
        chars: part.text.length,
        path: part.path ?? null,
        raw: { label: 'System prompt section (sent as the system message)', systemPrompt: part.text, path: part.path ?? null },
      });
    }
  }
  if (s.systemPromptOptions) {
    const text = JSON.stringify(s.systemPromptOptions, null, 2);
    items.push({ kind: 'context', id: 'context:system-prompt-options', name: 'structured prompt inputs', source: ` +
      "`${text.length} chars`" +
      String.raw`, description: 'Structured inputs Pi used to build the system prompt: selected tools, snippets, context files, skills, guidelines.', chars: text.length, path: null, raw: { label: 'Structured system prompt inputs', systemPromptOptions: s.systemPromptOptions } });
  }
  if (Array.isArray(s.sessionEntries)) {
    const text = JSON.stringify(s.sessionEntries, null, 2);
    const count = s.sessionEntries.length;
    items.push({ kind: 'context', id: 'context:session-entries', name: 'current session transcript', source: ` +
      "`${count} entries · ${text.length} chars`" +
      String.raw`, description: 'Persisted conversation entries for this session, including user/assistant/tool/custom entries recorded so far.', chars: text.length, path: null, raw: { label: 'Current session transcript (persisted session entries)', sessionEntries: s.sessionEntries } });
  }
  if (s.providerPayload) {
    const text = JSON.stringify(s.providerPayload, null, 2);
    items.push({ kind: 'context', id: 'context:provider-payload', name: 'current provider request payload', source: ` +
      "`${text.length} chars`" +
      String.raw`, description: 'Closest view of the current request sent to the model, including messages and active tool schemas when the provider includes them.', chars: text.length, path: null, raw: { label: 'Current provider request payload (actual model context)', providerPayload: s.providerPayload } });
  }
  return items;`,
  },
  {
    name: "pi-vcc: defensive budget check + deferred invisible continue",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "before-compact.ts",
    ],
    alreadyAppliedText: [
      "Defer continue with setImmediate to avoid nested _runAgentPrompt",
    ],
    oldText: `      // Queue through Pi's native follow-up path so a concurrent user prompt
      // wins cleanly instead of racing a low-level Agent.prompt([]) call.
      triggerInvisibleContinue(pi);
    } catch {
      // Non-critical — if context inspection fails, don't block compaction
    }
  });
};`,
    newText: `      // Defer continue with setImmediate to avoid nested _runAgentPrompt.
      // The session_compact handler runs synchronously inside the compaction
      // flow; triggering sendMessage synchronously creates a nested agent loop
      // that fails with the same over-context error. setImmediate defers past
      // the current event handler so the outer call stack has unwound.
      //
      // Also check budget: if context is still too full after compaction,
      // a retry would just overflow again. Skip the continue in that case.
      setImmediate(() => {
        // Safety: session may have ended during the defer window
        if (ctx.isIdle() && !completion.willRetry) return;

        // Budget check: ensure context is small enough for the model to produce output
        const usage = ctx.getContextUsage?.();
        if (usage?.tokens != null) {
          const contextWindow = (ctx as any).model?.contextWindow ?? 0;
          const maxTokens = (ctx as any).model?.maxTokens ?? 0;
          const overhead = contextWindow > 0
            ? Math.min(32768, Math.floor(contextWindow * 0.2)) : 32768;
          const safeBudget = contextWindow - maxTokens - overhead;
          if (usage.tokens > safeBudget) {
            try {
              ctx.ui?.notify?.(
                \`pi-vcc: skipping continue — context (\${formatTokens(usage.tokens)} tok) exceeds safe budget (\${formatTokens(safeBudget)} tok)\`,
                "warning",
              );
            } catch {}
            return;
          }
        }

        triggerInvisibleContinue(pi);
      });
    } catch {
      // Non-critical — if context inspection fails, don't block compaction
    }
  });
};`,
  },
  {
    name: "pi-vcc: proactive trigger guards against double/triple compaction",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "proactive-threshold.ts",
    ],
    alreadyAppliedText: [
      "skipping compaction — no new messages since the last compaction",
    ],
    oldText: `/**
 * Check if a configured threshold has been crossed and trigger compaction
 * if so. Safe to call from multiple event handlers — cooldown prevents
 * double-triggering.
 */
const checkAndTrigger = (ctx: ProactiveContext, source: string) => {
  const settings = loadSettings();
  const threshold = getModelThreshold(settings, ctx.model);

  // No threshold → nothing to do (pi-core's global threshold owns it)
  if (!threshold) return;

  const contextWindow = ctx.model?.contextWindow ?? 0;
  const effectiveThreshold = resolveTriggerTokens(threshold, contextWindow);
  if (effectiveThreshold == null) return;

  const usage = ctx.getContextUsage?.();
  if (!usage || usage.tokens === null) return;

  // This threshold's compaction trigger point.

  // Only trigger if context EXCEEDS the threshold.
  if (usage.tokens <= effectiveThreshold) return;

  // Cooldown guard — prevent double-trigger within 3s of last compaction.
  if (isCoolingDown()) return;

  try {
    const pct = Math.round((usage.tokens / contextWindow) * 100);
    ctx?.ui?.notify?.(\n      \`pi-vcc: [\${source}] Context at \${pct}% exceeds threshold (\${formatTokens(effectiveThreshold)} tok). Compacting...\`,\n      "info",\n    );
  } catch {}

  // Set cooldown IMMEDIATELY (before ctx.compact() runs) to prevent
  // pi-core's own _checkCompaction from also triggering compaction
  // on the same turn.
  setCooldown();

  // Mark that this compaction was triggered by us, so session_before_compact
  // doesn't cancel it if tokensBefore differs from getContextUsage().
  proactiveTriggerActive = true;

  ctx.compact?.();
};

/** Force compaction for Codex responses that report an output limit as an error. */
const triggerCodexOutputLimitCompaction = (ctx: ProactiveContext) => {
  if (isCoolingDown()) return;

  try {
    ctx?.ui?.notify?.(
      "pi-vcc: Codex reached its maximum output token limit. Compacting...",
      "info",
    );
  } catch {}

  setCooldown();
  proactiveTriggerActive = true;
  ctx.compact?.({ customInstructions: CODEX_OUTPUT_LIMIT_COMPACT_INSTRUCTION });
};

/** Force compaction when Codex omits the model identity from an overflow error. */
const triggerCodexContextOverflowCompaction = (ctx: ProactiveContext) => {
  if (isCoolingDown()) return;

  try {
    ctx?.ui?.notify?.(
      "pi-vcc: Codex input exceeded the context window. Compacting...",
      "info",
    );
  } catch {}

  setCooldown();
  proactiveTriggerActive = true;
  ctx.compact?.({ customInstructions: CODEX_CONTEXT_OVERFLOW_COMPACT_INSTRUCTION });
};`,
    newText: `/**
 * Trigger a compaction through the manual path, guarding against the
 * "Already compacted" no-op.
 *
 * The manual compact() throws when the last branch entry is already a
 * compaction (nothing new to summarize). That happens when a compaction
 * just completed and this trigger fires again before any new message was
 * appended — e.g. agent_end right after an auto/proactive compaction, or a
 * Codex output-limit/overflow error that lands on the same boundary.
 * Skipping the call (and swallowing the benign error as a backstop) keeps
 * the session from printing a scary "Compaction failed: Already
 * compacted" error right after a successful compaction.
 */
const requestCompaction = (ctx: ProactiveContext, customInstructions?: string) => {
  const branch = (ctx as any)?.sessionManager?.getBranch?.();
  if (Array.isArray(branch) && branch.length > 0) {
    const last = branch[branch.length - 1];
    if (last?.type === "compaction") {
      try {
        ctx?.ui?.notify?.(
          "pi-vcc: skipping compaction — no new messages since the last compaction.",
          "info",
        );
      } catch {}
      return;
    }
  }
  ctx.compact?.({
    customInstructions,
    onError: (err: Error) => {
      const msg = err?.message ?? String(err);
      if (
        msg === "Already compacted" ||
        msg === "Nothing to compact (session too small)" ||
        msg === "Compaction cancelled"
      ) {
        return; // benign no-op — don't surface a failed-compaction error line
      }
      try {
        ctx?.ui?.notify?.(\`Compaction failed: \${msg}\`, "error");
      } catch {}
    },
  });
};

/**
 * Check if a configured threshold has been crossed and trigger compaction
 * if so. Safe to call from multiple event handlers — cooldown prevents
 * double-triggering.
 */
const checkAndTrigger = (ctx: ProactiveContext, source: string) => {
  const settings = loadSettings();
  const threshold = getModelThreshold(settings, ctx.model);

  // No threshold → nothing to do (pi-core's global threshold owns it)
  if (!threshold) return;

  const contextWindow = ctx.model?.contextWindow ?? 0;
  const effectiveThreshold = resolveTriggerTokens(threshold, contextWindow);
  if (effectiveThreshold == null) return;

  const usage = ctx.getContextUsage?.();
  if (!usage || usage.tokens === null) return;

  // This threshold's compaction trigger point.

  // Only trigger if context EXCEEDS the threshold.
  if (usage.tokens <= effectiveThreshold) return;

  // Cooldown guard — prevent double-trigger within 3s of last compaction.
  if (isCoolingDown()) return;

  try {
    const pct = Math.round((usage.tokens / contextWindow) * 100);
    ctx?.ui?.notify?.(\n      \`pi-vcc: [\${source}] Context at \${pct}% exceeds threshold (\${formatTokens(effectiveThreshold)} tok). Compacting...\`,\n      "info",\n    );
  } catch {}

  // Set cooldown IMMEDIATELY (before ctx.compact() runs) to prevent
  // pi-core's own _checkCompaction from also triggering compaction
  // on the same turn.
  setCooldown();

  // Mark that this compaction was triggered by us, so session_before_compact
  // doesn't cancel it if tokensBefore differs from getContextUsage().
  proactiveTriggerActive = true;

  requestCompaction(ctx);
};

/** Force compaction for Codex responses that report an output limit as an error. */
const triggerCodexOutputLimitCompaction = (ctx: ProactiveContext) => {
  if (isCoolingDown()) return;

  try {
    ctx?.ui?.notify?.(
      "pi-vcc: Codex reached its maximum output token limit. Compacting...",
      "info",
    );
  } catch {}

  setCooldown();
  proactiveTriggerActive = true;
  requestCompaction(ctx, CODEX_OUTPUT_LIMIT_COMPACT_INSTRUCTION);
};

/** Force compaction when Codex omits the model identity from an overflow error. */
const triggerCodexContextOverflowCompaction = (ctx: ProactiveContext) => {
  if (isCoolingDown()) return;

  try {
    ctx?.ui?.notify?.(
      "pi-vcc: Codex input exceeded the context window. Compacting...",
      "info",
    );
  } catch {}

  setCooldown();
  proactiveTriggerActive = true;
  requestCompaction(ctx, CODEX_CONTEXT_OVERFLOW_COMPACT_INSTRUCTION);
};`,
  },
  {
    name: "pi-vcc: proactive hook imports for pi-core threshold mirror",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "proactive-threshold.ts",
    ],
    alreadyAppliedText: ['import { readFileSync } from "fs";'],
    oldText: `import { loadSettings, getModelThreshold, isPiCoreCompactionEnabled, resolveTriggerTokens } from "../core/settings";`,
    newText: `import { loadSettings, getModelThreshold, isPiCoreCompactionEnabled, resolveTriggerTokens } from "../core/settings";
import { readFileSync } from "fs";
import { join } from "path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";`,
  },
  {
    name: "pi-vcc: proactive threshold mirrors pi-core reserveTokens",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "proactive-threshold.ts",
    ],
    alreadyAppliedText: ["const readPiCoreReserveTokens"],
    oldText: `const hasCurrentModelIdentity = (message: unknown, model: any): boolean => {`,
    newText: `/**
 * Mirror pi-core's compaction.reserveTokens (settings-manager default
 * 16384, project overrides global). Used to detect when pi-core's own
 * _checkCompaction will fire on the same agent_end so we don't race it.
 *
 * Decision: we deliberately do NOT set reserveTokens — the shipped
 * .pi/settings.json carries no compaction block, so this resolves to the
 * pi-core DEFAULT 16384 (a larger 20480 override was considered and rejected —
 * full rationale: the repo's docs/architecture.md, "Compaction reservation").
 */
const readPiCoreReserveTokens = (projectCwd?: string): number => {
  const readReserve = (path: string): number | undefined => {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8"));
      const value = (parsed as any)?.compaction?.reserveTokens;
      return typeof value === "number" ? value : undefined;
    } catch {
      return undefined;
    }
  };
  if (projectCwd) {
    const projectValue = readReserve(join(projectCwd, CONFIG_DIR_NAME, "settings.json"));
    if (typeof projectValue === "number") return projectValue;
  }
  const globalValue = readReserve(join(getAgentDir(), "settings.json"));
  if (typeof globalValue === "number") return globalValue;
  return 16384;
};

const hasCurrentModelIdentity = (message: unknown, model: any): boolean => {`,
  },
  {
    name: "pi-vcc: proactive trigger defers to pi-core threshold compaction",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "proactive-threshold.ts",
    ],
    alreadyAppliedText: ["pi-core runs its own threshold check"],
    oldText: `  const usage = ctx.getContextUsage?.();
  if (!usage || usage.tokens === null) return;

  // This threshold's compaction trigger point.

  // Only trigger if context EXCEEDS the threshold.
  if (usage.tokens <= effectiveThreshold) return;

  // Cooldown guard — prevent double-trigger within 3s of last compaction.
  if (isCoolingDown()) return;

  try {
    const pct = Math.round((usage.tokens / contextWindow) * 100);
    ctx?.ui?.notify?.(
      \`pi-vcc: [\${source}] Context at \${pct}% exceeds threshold (\${formatTokens(effectiveThreshold)} tok). Compacting...\`,
      "info",
    );
  } catch {}`,
    newText: `  const usage = ctx.getContextUsage?.();
  if (!usage || usage.tokens === null) return;

  const cwd = (ctx as any)?.sessionManager?.getCwd?.();

  // When this is the agent_end hook, pi-core runs its own threshold check
  // (compaction.reserveTokens) AFTER the extension event settles, in
  // _handlePostAgentRun. If pi-core will compact anyway, don't start a
  // redundant manual compact: the manual path suspends at abort(), pi-core
  // would append its compaction entry first, and the manual compact would
  // then resume into "Already compacted" — surfacing an error right after a
  // successful compaction. pi-core's compaction still gets the pi-vcc
  // summary (before-compact hook with overrideDefaultCompaction), so letting
  // it win loses nothing.
  if (source === "auto" && isPiCoreCompactionEnabled(cwd) && contextWindow > 0) {
    const piCoreReserveTokens = readPiCoreReserveTokens(cwd);
    if (usage.tokens > contextWindow - piCoreReserveTokens) {
      return; // pi-core compacts on this agent_end; avoid the duplicate trigger
    }
  }

  // This threshold's compaction trigger point.

  // Only trigger if context EXCEEDS the threshold.
  if (usage.tokens <= effectiveThreshold) return;

  // Cooldown guard — prevent double-trigger within 3s of last compaction.
  if (isCoolingDown()) return;

  try {
    const pct = Math.round((usage.tokens / contextWindow) * 100);
    ctx?.ui?.notify?.(
      \`pi-vcc: [\${source}] Context at \${pct}% exceeds threshold (\${formatTokens(effectiveThreshold)} tok). Compacting...\`,
      "info",
    );
  } catch {}`,
  },
  {
    name: "pi-vcc: make deferred invisible continue resilient to stale ctx",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "before-compact.ts",
    ],
    alreadyAppliedText: [
      "swallow and move on instead of crashing with an uncaught error",
    ],
    oldText: `      // Defer continue with setImmediate to avoid nested _runAgentPrompt.
      // The session_compact handler runs synchronously inside the compaction
      // flow; triggering sendMessage synchronously creates a nested agent loop
      // that fails with the same over-context error. setImmediate defers past
      // the current event handler so the outer call stack has unwound.
      //
      // Also check budget: if context is still too full after compaction,
      // a retry would just overflow again. Skip the continue in that case.
      setImmediate(() => {
        // Safety: session may have ended during the defer window
        if (ctx.isIdle() && !completion.willRetry) return;

        // Budget check: ensure context is small enough for the model to produce output
        const usage = ctx.getContextUsage?.();
        if (usage?.tokens != null) {
          const contextWindow = (ctx as any).model?.contextWindow ?? 0;
          const maxTokens = (ctx as any).model?.maxTokens ?? 0;
          const overhead = contextWindow > 0
            ? Math.min(32768, Math.floor(contextWindow * 0.2)) : 32768;
          const safeBudget = contextWindow - maxTokens - overhead;
          if (usage.tokens > safeBudget) {
            try {
              ctx.ui?.notify?.(
                \`pi-vcc: skipping continue — context (\${formatTokens(usage.tokens)} tok) exceeds safe budget (\${formatTokens(safeBudget)} tok)\`,
                "warning",
              );
            } catch {}
            return;
          }
        }

        triggerInvisibleContinue(pi);
      });`,
    newText: `      // Defer continue with setImmediate to avoid nested _runAgentPrompt.
      // The session_compact handler runs synchronously inside the compaction
      // flow; triggering sendMessage synchronously creates a nested agent loop
      // that fails with the same over-context error. setImmediate defers past
      // the current event handler so the outer call stack has unwound.
      //
      // Also check budget: if context is still too full after compaction,
      // a retry would just overflow again. Skip the continue in that case.
      setImmediate(() => {
        try {
          // Safety: session may have ended during the defer window
          if (ctx.isIdle() && !completion.willRetry) return;

          // Budget check: ensure context is small enough for the model to produce output
          const usage = ctx.getContextUsage?.();
          if (usage?.tokens != null) {
            const contextWindow = (ctx as any).model?.contextWindow ?? 0;
            const maxTokens = (ctx as any).model?.maxTokens ?? 0;
            const overhead = contextWindow > 0
              ? Math.min(32768, Math.floor(contextWindow * 0.2)) : 32768;
            const safeBudget = contextWindow - maxTokens - overhead;
            if (usage.tokens > safeBudget) {
              try {
                ctx.ui?.notify?.(
                \`pi-vcc: skipping continue — context (\${formatTokens(usage.tokens)} tok) exceeds safe budget (\${formatTokens(safeBudget)} tok)\`,
                "warning",
              );
              } catch {}
              return;
            }
          }

          triggerInvisibleContinue(pi);
        } catch {
          // The extension ctx can become stale (session replaced/reloaded via
          // newSession/fork/switchSession/reload between scheduling and this
          // callback), which makes every ctx.* accessor throw "This extension
          // ctx is stale...". The post-compaction resume is best-effort —
          // swallow and move on instead of crashing with an uncaught error.
        }
      });`,
  },
  {
    name: "pi-vcc: skip invisible continue for auto-compaction (pi-core owns the resume)",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "before-compact.ts",
    ],
    alreadyAppliedText: ["pi-core owns the resume for overflow recovery"],
    oldText: `          // Safety: session may have ended during the defer window
          if (ctx.isIdle() && !completion.willRetry) return;

          // Budget check: ensure context is small enough for the model to produce output`,
    newText: `          // Safety: session may have ended during the defer window
          if (ctx.isIdle() && !completion.willRetry) return;

          // little-coder: pi-core owns the resume for overflow recovery.
          // When willRetry=true, _checkCompaction() has already stripped the
          // error message and _runAutoCompaction("overflow", true) returns
          // true, so the run loop calls agent.continue() itself and the
          // model resumes from the compacted context. Queueing an invisible
          // continue on top of that leaves a stale follow-up in pi-core's
          // queue, delivered one-at-a-time at the next clean stop — i.e. after
          // the model has already finished the task — producing phantom turns
          // in which it restates its own final message. Threshold compaction
          // keeps the invisible continue: _runAutoCompaction("threshold",
          // false) only returns true when messages are already queued, so the
          // queued continue is what lets the run loop resume a
          // length-stopped or interrupted turn.
          if (completion.willRetry) {
            return;
          }

          // Budget check: ensure context is small enough for the model to produce output`,
  },
  {
    name: "pi-vcc: resume on generic context-overflow errors after compaction",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "before-compact.ts",
    ],
    alreadyAppliedText: ["isContextOverflow(lastMsg)"],
    oldText: `  if (message.stopReason === "error") {
    return allowCodexRecovery && (
      isCodexOutputLimitError(lastMsg) ||
      isCodexContextOverflowError(lastMsg)
    );
  }
  return true;
};`,
    newText: `  if (message.stopReason === "error") {
    if (allowCodexRecovery && (
      isCodexOutputLimitError(lastMsg) ||
      isCodexContextOverflowError(lastMsg)
    )) {
      return true;
    }
    // little-coder: a generic context-overflow / input-too-long error should
    // re-enter the agent loop after compaction (pi-core's overflow path does
    // not drive the resume when pi-vcc owns compaction).
    if (isContextOverflow(lastMsg)) return true;
    return false;
  }
  return true;
};`,
  },
  {
    name: "pi-vcc: import isContextOverflow for resume detection",
    path: [
      "node_modules",
      "@monotykamary",
      "pi-vcc",
      "src",
      "hooks",
      "before-compact.ts",
    ],
    alreadyAppliedText: [
      'import { isContextOverflow } from "@earendil-works/pi-ai/compat";',
    ],
    oldText: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "fs";`,
    newText: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isContextOverflow } from "@earendil-works/pi-ai/compat";
import { writeFileSync } from "fs";`,
  },
  {
    name: "pi-ai: detect truncated input-length overflow error",
    path: [
      "node_modules",
      "@earendil-works",
      "pi-ai",
      "dist",
      "utils",
      "overflow.js",
    ],
    alreadyAppliedText: ["Input length exceeds the maximum allowed length"],
    oldText: `    /exceeds (?:the )?maximum allowed input length of [\\d,]+ tokens?/i, // OpenRouter/Poolside`,
    newText: `    /exceeds (?:the )?maximum allowed (?:input )?length(?: of [\\d,]+ tokens?)?/i, // OpenRouter/Poolside (incl. truncated "Input length exceeds the maximum allowed length" variant)`,
  },
  {
    // Root-cause fix for the "jsonrpc" hard crash (pi exiting due to
    // uncaughtException, stack through vscode-jsonrpc/lib/node/ril.js).
    // vscode-jsonrpc 8.x Connection.sendRequest builds its result with
    // `new Promise(async (resolve, reject) => {...})`; when the request WRITE
    // fails (dead LSP pipe: server died mid-initialize, /new shutdown of a
    // stale session whose server already died, OOM-killed server, ...), the
    // catch block's trailing `throw error;` runs inside that async Promise
    // executor, so it only rejects the executor's IMPLICIT promise — the one
    // new Promise() discards. That floating rejection has no handler, pi
    // registers no unhandledRejection listener, and Node >= 15 escalates it
    // to uncaughtException: the whole pi process crashes even though the
    // caller-visible promise IS properly rejected one line above the throw.
    // Removing the rethrow keeps behavior identical for callers (they still
    // get a MessageWriteError ResponseError) and stops the leak at the
    // source. The LSP extension also installs a process-level
    // unhandledRejection guard (lsp-core.ts) as a safety net in case this
    // patch is ever skipped (upstream text change) or a newer leak path
    // appears.
    name: "vscode-jsonrpc: sendRequest write failure must not leak an unhandled rejection",
    path: ["node_modules", "vscode-jsonrpc", "lib", "common", "connection.js"],
    oldText: `                    responsePromise.reject(new messages_1.ResponseError(messages_1.ErrorCodes.MessageWriteError, error.message ? error.message : 'Unknown reason'));
                    throw error;
                }
            });`,
    newText: `                    responsePromise.reject(new messages_1.ResponseError(messages_1.ErrorCodes.MessageWriteError, error.message ? error.message : 'Unknown reason'));
                    // little-coder: upstream also did "throw error;" here, but this is an
                    // async Promise executor, so the throw only rejects the executor's
                    // implicit promise (discarded by new Promise) — a floating unhandled
                    // rejection that crashes pi (no unhandledRejection handler; Node >= 15
                    // escalates to uncaughtException) whenever a request write hits a dead
                    // LSP pipe. The caller-visible promise is already rejected above; the
                    // rethrow added nothing.
                }
            });`,
  },
  {
    name: "plannotator preserve user model after plan approval",
    path: ["node_modules", "@plannotator", "pi-extension", "index.ts"],
    oldText: `\tasync function applyPhaseConfig(ctx: ExtensionContext, opts: { restoreSavedState?: boolean } = {}): Promise<void> {\n\t\tconst profile = getPhaseProfile();\n\t\tif (opts.restoreSavedState !== false && savedState) {\n\t\t\tawait restoreSavedState(ctx);\n\t\t}\n\n\t\tif (phase === "planning" || phase === "executing") {`,
    newText: `\tasync function applyPhaseConfig(ctx: ExtensionContext, opts: { restoreSavedState?: boolean } = {}): Promise<void> {\n\t\tconst profile = getPhaseProfile();\n\t\t// little-coder: capture the user's model before phase profile overrides.\n\t\t// When restoreSavedState is true (plan approved), preserve the original model.\n\t\tlet littleCoderPreApplyModel: { provider: string; id: string } | null = null;\n\t\tif (opts.restoreSavedState !== false && savedState?.model) {\n\t\t\tlittleCoderPreApplyModel = { provider: savedState.model.provider, id: savedState.model.id };\n\t\t}\n\t\tif (opts.restoreSavedState !== false && savedState) {\n\t\t\tawait restoreSavedState(ctx);\n\t\t}\n\n\t\tif (phase === "planning" || phase === "executing") {`,
    alreadyAppliedText: ["littleCoderPreApplyModel"],
  },
  {
    // Root-cause fix for the "model switches back to the default after a
    // plannotator call" report: savedState.model is captured ONCE when
    // planning starts. Re-applying it (on plan approval, idle exit, or the
    // session_start/session_tree resync) reverts any model the user switched
    // to mid-plan back to the plan-entry model — usually the session
    // default. The user's current model wins. Stage 2 below applies the same
    // to the thinking level. (The model-preserve extension, written to counter this, is
    // a production no-op — plannotator never puts its framing in the system
    // prompt, so its detection never fires — and was removed with this fix.)
    name: "plannotator skip stale model restore on phase exit",
    path: ["node_modules", "@plannotator", "pi-extension", "index.ts"],
    oldText: `\tasync function restoreSavedState(ctx: ExtensionContext): Promise<void> {\n\t\tif (!savedState) return;\n\n\t\tif (savedState.model) {\n\t\t\tawait applyModelRef(savedState.model, ctx, "restore");\n\t\t}\n\t\tpi.setThinkingLevel(savedState.thinkingLevel);\n\t}`,
    newText: `\tasync function restoreSavedState(ctx: ExtensionContext): Promise<void> {\n\t\tif (!savedState) return;\n\n\t\t// little-coder: intentionally do NOT re-apply savedState.model here.\n\t\t// It was captured once when planning started, so re-applying it on\n\t\t// plan approval, idle exit, or session-resume/branch resync reverts\n\t\t// any model the user switched to mid-plan back to the plan-entry\n\t\t// model (often the session default). The user's current model wins.\n\t\tpi.setThinkingLevel(savedState.thinkingLevel);\n\t}`,
    // Marker for the migrated text (stage 2 below rewrites the comment) -
    // keeps postinstall idempotent on installs that already have the final
    // text.
    alreadyAppliedText: [
      "little-coder: intentionally do NOT re-apply savedState.model or",
    ],
  },
  {
    // Stage 2 of the stale-restore fix (user request): stop restoring the
    // plan-entry thinking level too - a mid-plan thinking-level change must
    // not be reverted on approval, idle exit, or session resync. Idempotent
    // because newText is the final restoreSavedState body.
    name: "plannotator skip stale thinking-level restore on phase exit",
    path: ["node_modules", "@plannotator", "pi-extension", "index.ts"],
    oldText: `\tasync function restoreSavedState(ctx: ExtensionContext): Promise<void> {\n\t\tif (!savedState) return;\n\n\t\t// little-coder: intentionally do NOT re-apply savedState.model here.\n\t\t// It was captured once when planning started, so re-applying it on\n\t\t// plan approval, idle exit, or session-resume/branch resync reverts\n\t\t// any model the user switched to mid-plan back to the plan-entry\n\t\t// model (often the session default). The user's current model wins.\n\t\tpi.setThinkingLevel(savedState.thinkingLevel);\n\t}`,
    newText: `\tasync function restoreSavedState(ctx: ExtensionContext): Promise<void> {\n\t\tif (!savedState) return;\n\n\t\t// little-coder: intentionally do NOT re-apply savedState.model or\n\t\t// savedState.thinkingLevel here. Both were captured once when\n\t\t// planning started, so re-applying them on plan approval, idle\n\t\t// exit, or session-resume/branch resync reverts any model or\n\t\t// thinking level the user switched to mid-plan back to the\n\t\t// plan-entry values (often the session defaults). The user's\n\t\t// current model and thinking level win.\n\t}`,
  },
  {
    name: "plannotator remove the bottom task-list widget",
    path: ["node_modules", "@plannotator", "pi-extension", "index.ts"],
    oldText: `\tfunction updateWidget(ctx: ExtensionContext): void {\n\t\tif (phase === "executing" && checklistItems.length > 0) {\n\t\t\tconst lines = checklistItems.map((item) => {\n\t\t\t\tif (item.completed) {\n\t\t\t\t\treturn (\n\t\t\t\t\t\tctx.ui.theme.fg("success", "☑ ") +\n\t\t\t\t\t\tctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(item.text))\n\t\t\t\t\t);\n\t\t\t\t}\n\t\t\t\treturn \`\${ctx.ui.theme.fg("muted", "☐ ")}\${item.text}\`;\n\t\t\t});\n\t\t\tctx.ui.setWidget("plannotator-progress", lines);\n\t\t} else {\n\t\t\tctx.ui.setWidget("plannotator-progress", undefined);\n\t\t}\n\t}`,
    newText: `\tfunction updateWidget(ctx: ExtensionContext): void {\n\t\t// little-coder: the bottom-of-screen task list is intentionally\n\t\t// removed (user preference — it lingered for the whole execution\n\t\t// phase and past incomplete steps). Only ever clear the widget, so\n\t\t// a list left behind by an older plannotator version is wiped on\n\t\t// the next refresh.\n\t\tctx.ui.setWidget("plannotator-progress", undefined);\n\t}`,
    alreadyAppliedText: [
      "little-coder: the bottom-of-screen task list is intentionally",
    ],
  },

  // ---------------------------------------------------------------------
  // pi-coding-agent BUNDLE chunk patches (the TUI/RPC runtime — the `pi` bin
  // runs dist/bundle/cli.js → a version-hashed chunk; dist/core/*.js and
  // dist/modes/interactive/*.js are NOT the runtime). Makes a prompt held in
  // preflight (e.g. queued for a little-coder global concurrency slot) VISIBLE
  // and CANCELABLE in the TUI: Esc cancels it (text back to the editor), a
  // second submission queues visibly via steer, the working indicator shows
  // the wait live, session.abort()/ctx.abort() abort it, and ctx.signal is
  // the pending-prompt controller's signal (so the slot wait — and the
  // mid-run user-wait re-acquire wait — are abortable).
  // ---------------------------------------------------------------------
  {
    name: "pi bundle: AgentSession._pendingPrompt field",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `_bashAbortControllers=new Set;_pendingBashMessages=[];`,
    newText: `_bashAbortControllers=new Set;_pendingBashMessages=[];/* little-coder: a submitted prompt still in preflight (not yet handed to the agent loop) — { controller, text } or void 0 */_pendingPrompt=void 0;`,
  },
  {
    name: "pi bundle: prompt() declares the call-local pendingPrompt (stable controller ref across the cancel window)",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `preflightResult=options?.preflightResult,messages;try{`,
    newText: `preflightResult=options?.preflightResult,messages,pendingPrompt;try{`,
  },
  {
    name: "pi bundle: prompt() queues behind a pending preflight + installs the cancelable marker",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `,this.isStreaming){if(!options?.streamingBehavior)throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");options.streamingBehavior==="followUp"?await this._queueFollowUp(expandedText,currentImages):await this._queueSteer(expandedText,currentImages),preflightResult?.(!0);return}`,
    newText: `,this.isStreaming||this._pendingPrompt!==void 0){/* little-coder: a prompt held in preflight (e.g. queued for a global concurrency slot) makes this a visible steering queue, never a second invisible racing preflight (the loser's agent.prompt() would throw and its message be lost/duplicated); pending defaults to steer */let behavior=options?.streamingBehavior??(this.isStreaming?void 0:"steer");if(!behavior)throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");behavior==="followUp"?await this._queueFollowUp(expandedText,currentImages):await this._queueSteer(expandedText,currentImages),preflightResult?.(!0);return}/* little-coder: pending-prompt marker — the preflight below (model validation, pre-send compaction check, before_agent_start handlers where the global concurrency slot wait happens) is now cancelable via cancelPendingPrompt()/session.abort(); cleared at handoff or on any early return/throw. The controller is ALSO captured in the call-local pendingPrompt (declared at the top of prompt()) — cancelPendingPrompt() clears the field (getters must go quiet) but the handoff still needs the controller to honor a cancel that landed while extension handlers were running */pendingPrompt=this._pendingPrompt={controller:new AbortController,text:expandedText};`,
  },
  {
    name: "pi bundle: prompt() clears the marker on throw / honors a preflight cancel at handoff",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `catch(error){throw preflightResult?.(!1),error}messages&&(preflightResult?.(!0),await this._runAgentPrompt(messages))}`,
    newText: `catch(error){throw this._pendingPrompt=void 0,preflightResult?.(!1),error}if(!messages){this._pendingPrompt=void 0;return}/* little-coder: handoff — clear the marker; a preflight cancel that landed while extension handlers were still running must not start the run (the prompt was never persisted). The controller comes from the call-local pendingPrompt (the field may already be cleared by cancelPendingPrompt) */let preflightController=pendingPrompt?.controller;this._pendingPrompt=void 0;if(preflightController?.signal.aborted){preflightResult?.(!1);return}preflightResult?.(!0);await this._runAgentPrompt(messages)}`,
  },
  {
    name: "pi bundle: pendingMessageCount includes the pending prompt + isPromptPending/cancelPendingPrompt",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `get pendingMessageCount(){return this._steeringMessages.length+this._followUpMessages.length}getSteeringMessages()`,
    newText: `get pendingMessageCount(){return this._steeringMessages.length+this._followUpMessages.length+(this._pendingPrompt!==void 0?1:0)}/* little-coder: a submitted prompt held in preflight (e.g. queued for a global concurrency slot) counts as a pending message — the host accepted it but has not delivered it yet */get isPromptPending(){return this._pendingPrompt!==void 0}/* little-coder: cancel a prompt still in preflight; the run never starts and the prompt is not persisted; returns the prompt text (so the TUI can restore it to the editor) or void 0 when nothing is pending */cancelPendingPrompt(){let pending=this._pendingPrompt;if(!pending)return void 0;this._pendingPrompt=void 0,pending.controller.abort();return pending.text}getSteeringMessages()`,
  },
  {
    name: "pi bundle: session.abort() cancels a pending preflight",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `async abort(){this.abortRetry(),this.abortCompaction(),this.abortBranchSummary(),this.agent.abort(),await this.waitForIdle()}`,
    newText: `async abort(){this.cancelPendingPrompt(),this.abortRetry(),this.abortCompaction(),this.abortBranchSummary(),this.agent.abort(),await this.waitForIdle()}`,
  },
  {
    name: "pi bundle: dispose() cancels a pending preflight",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `dispose(){try{this.abortRetry(),this.abortCompaction(),this.abortBranchSummary(),this.abortBash()`,
    newText: `dispose(){try{this.cancelPendingPrompt(),this.abortRetry(),this.abortCompaction(),this.abortBranchSummary(),this.abortBash()`,
  },
  {
    name: "pi bundle: extension ctx.getSignal falls back to the pending-prompt signal",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `getSignal:()=>this.agent.signal,abort:()=>{`,
    newText: `/* little-coder: while a prompt is held in preflight there is no active run (agent.signal is void 0) — expose the pending-prompt controller's signal instead, so an extension await (the global concurrency slot wait, the mid-run user-wait re-acquire wait) is abortable: ctx.abort() / TUI Esc / session.abort() all resolve it */getSignal:()=>this.agent.signal??this._pendingPrompt?.controller.signal,abort:()=>{`,
  },
  {
    name: "pi bundle TUI: Esc cancels a pending preflight (restores its text)",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `this.defaultEditor.onEscape=()=>{if(this.session.isStreaming)this.restoreQueuedMessagesToEditor({abort:!0});else if(this.session.isBashRunning)`,
    newText: `this.defaultEditor.onEscape=()=>{if(this.session.isStreaming)this.restoreQueuedMessagesToEditor({abort:!0});else if(this.session.isPromptPending)this.cancelPendingPromptUi();/* little-coder: a preflight-held prompt (e.g. queued for a global concurrency slot) — cancel it; its text (plus anything queued behind it) goes back to the editor */else if(this.session.isBashRunning)`,
  },
  {
    name: "pi bundle TUI: extension abortHandler cancels a pending preflight",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `mode:"tui",abortHandler:()=>{this.restoreQueuedMessagesToEditor({abort:!0})},commandContextActions:{`,
    newText: `mode:"tui",abortHandler:()=>{/* little-coder: a preflight-held prompt has no active run to abort — cancel it (text + queued messages restored to the editor) instead */if(this.cancelPendingPromptUi())return;this.restoreQueuedMessagesToEditor({abort:!0})},commandContextActions:{`,
  },
  {
    name: "pi bundle TUI: shortcut-ctx abort cancels a pending preflight",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `signal:this.session.agent.signal,abort:()=>{this.restoreQueuedMessagesToEditor({abort:!0})},hasPendingMessages:`,
    newText: `signal:this.session.agent.signal,abort:()=>{this.cancelPendingPromptUi()||this.restoreQueuedMessagesToEditor({abort:!0})},hasPendingMessages:`,
  },
  {
    name: "pi bundle TUI: submit while a preflight is pending queues via steer (visible)",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `if(this.session.isStreaming){this.editor.addToHistory?.(text),this.editor.setText(""),await this.session.prompt(text,{streamingBehavior:"steer"})`,
    newText: `if(this.session.isStreaming||this.session.isPromptPending){/* little-coder: a preflight-held prompt (e.g. queued for a global concurrency slot) queues visibly via steer instead of starting a second invisible preflight */this.editor.addToHistory?.(text),this.editor.setText(""),await this.session.prompt(text,{streamingBehavior:"steer"})`,
  },
  {
    name: "pi bundle TUI: setWorkingMessage shows the working indicator live while a preflight is pending",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `setWorkingMessage:message=>{this.workingMessage=message,this.activeStatusIndicator?.kind==="working"&&this.activeStatusIndicator.setMessage(message??this.defaultWorkingMessage)}`,
    newText: `setWorkingMessage:message=>{this.workingMessage=message,this.activeStatusIndicator?.kind==="working"&&this.activeStatusIndicator.setMessage(message??this.defaultWorkingMessage),/* little-coder: a preflight queue wait (global concurrency cap) happens before any turn starts, when the working indicator is not up yet — show it live so a held prompt is visible (and Esc-cancelable) instead of the TUI looking idle */message&&this.session.isPromptPending&&(this.activeStatusIndicator?.kind!=="working"&&this.showWorkingStatusIndicator(),this.ui.requestRender())}`,
  },
  {
    name: "pi bundle TUI: cancelPendingPromptUi() — restore the cancelled prompt's text + queued messages to the editor",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `restoreQueuedMessagesToEditor(options){let{steering,followUp}=this.clearAllQueues()`,
    newText: `/* little-coder: cancel a prompt held in preflight (e.g. queued for a global concurrency slot): its text — plus any steering/follow-up messages queued behind it — is restored to the editor; returns whether a pending prompt was cancelled. restoreQueuedMessagesToEditor early-returns (editor untouched) when nothing was queued, so restore the text directly in that case. */cancelPendingPromptUi(){let text=this.session.cancelPendingPrompt();if(text===void 0)return!1;let restored=this.restoreQueuedMessagesToEditor({currentText:text});if(restored===0&&text)this.editor.setText(text);return this.clearStatusIndicator(),this.showStatus("Cancelled queued message"),this.ui.requestRender(),!0}restoreQueuedMessagesToEditor(options){let{steering,followUp}=this.clearAllQueues()`,
  },
  {
    name: "pi bundle: SessionManager session-store pruning counter field",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `fileEntries=[];byId=new Map;`,
    newText: `fileEntries=[];byId=new Map;_lcPruned=0;/* little-coder: number of entries whose payloads were pruned by _lcPruneBeforeCompaction (0 = full store, no rehydrate needed) */`,
  },
  {
    name: "pi bundle: SessionManager store-pruning helpers (_lcPruneBeforeCompaction / _lcRehydrate, incl. synthetic-keep-id fallback)",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `_appendEntry(entry){this.fileEntries.push(entry),this.byId.set(entry.id,entry),this.leafId=entry.id,this._persist(entry)}`,
    newText: `_appendEntry(entry){this.fileEntries.push(entry),this.byId.set(entry.id,entry),this.leafId=entry.id,this._persist(entry)}/* little-coder: session-store payload pruning. The compaction entry already excludes everything before firstKeptEntryId from the model context, so the content payloads (message/custom_message) of older entries are dead weight in the append-only in-memory store; empty them so a long-lived process stops growing with session length. Only the content arrays are emptied — every other field (usage, stopReason, api, provider, model, timestamp, ...) is kept because TUI rendering and cache-miss detection read them from every entry. The session file on disk is never modified. Any operation that can re-enter a pruned region (branch/resetLeaf/branchWithSummary/createBranchedSession) rehydrates the full file first via setSessionFile (re-read + re-index). In-memory sessions (persist=false) are never pruned — they have no file to rehydrate from. */_lcRehydrate(){if(this._lcPruned>0&&this.persist&&this.sessionFile){try{this.setSessionFile(this.sessionFile)}catch{}this._lcPruned=0}}_lcPruneBeforeCompaction(keepFromId){if(!this.persist||!this.sessionFile)return;let stopId=keepFromId;if(!stopId){let leaf=this.leafId?this.byId.get(this.leafId):void 0;if(!leaf||leaf.type!=="compaction")return;stopId=leaf.id}let stop=-1;for(let i=0;i<this.fileEntries.length;i++)if(this.fileEntries[i].id===stopId){stop=i;break}if(stop<0){/* little-coder: synthetic keep id (no-minimum-size compaction keeps nothing) — prune everything before the compaction entry just appended */let leaf=this.leafId?this.byId.get(this.leafId):void 0;if(!leaf||leaf.type!=="compaction")return;for(let i=0;i<this.fileEntries.length;i++)if(this.fileEntries[i].id===leaf.id){stop=i;break}}if(stop<=0)return;for(let i=stop-1;i>=0;i--){let e=this.fileEntries[i];if(e.type==="message"&&e.message){if(e.message.content){e.message.content=[];this._lcPruned++}}else if(e.type==="custom_message"&&e.content){e.content=[];this._lcPruned++}}}`,
  },
  {
    name: "pi bundle: SessionManager.appendCompaction prunes pre-compaction message payloads",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `appendCompaction(summary,firstKeptEntryId,tokensBefore,details,fromHook,usage){let entry={type:"compaction",id:generateId(this.byId),parentId:this.leafId,timestamp:new Date().toISOString(),summary,firstKeptEntryId,tokensBefore,details,usage,fromHook};return this._appendEntry(entry),entry.id}`,
    newText: `appendCompaction(summary,firstKeptEntryId,tokensBefore,details,fromHook,usage){let entry={type:"compaction",id:generateId(this.byId),parentId:this.leafId,timestamp:new Date().toISOString(),summary,firstKeptEntryId,tokensBefore,details,usage,fromHook};/* little-coder: the compaction entry is now on the tree and its pre-keep-window entries are context-dead — free their payloads */return this._appendEntry(entry),this._lcPruneBeforeCompaction(firstKeptEntryId),entry.id}`,
  },
  {
    name: "pi bundle: SessionManager branch/resetLeaf/branchWithSummary rehydrate before moving the leaf",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `branch(branchFromId){if(!this.byId.has(branchFromId))throw new Error(\`Entry \${branchFromId} not found\`);this.leafId=branchFromId}resetLeaf(){this.leafId=null}branchWithSummary(branchFromId,summary,details,fromHook,usage){if(branchFromId!==null&&!this.byId.has(branchFromId))throw new Error(\`Entry \${branchFromId} not found\`);let fromId=this.leafId??"root";this.leafId=branchFromId;let entry={type:"branch_summary",id:generateId(this.byId),parentId:branchFromId,timestamp:new Date().toISOString(),fromId,summary,details,usage,fromHook};return this._appendEntry(entry),entry.id}`,
    newText: `branch(branchFromId){if(!this.byId.has(branchFromId))throw new Error(\`Entry \${branchFromId} not found\`);/* little-coder: the target may sit in a pruned region — restore the full store from disk before moving the leaf */this._lcRehydrate();this.leafId=branchFromId}resetLeaf(){this._lcRehydrate();this.leafId=null}branchWithSummary(branchFromId,summary,details,fromHook,usage){if(branchFromId!==null&&!this.byId.has(branchFromId))throw new Error(\`Entry \${branchFromId} not found\`);this._lcRehydrate();let fromId=this.leafId??"root";this.leafId=branchFromId;let entry={type:"branch_summary",id:generateId(this.byId),parentId:branchFromId,timestamp:new Date().toISOString(),fromId,summary,details,usage,fromHook};return this._appendEntry(entry),entry.id}`,
  },
  {
    name: "pi bundle: SessionManager.createBranchedSession rehydrates before path extraction",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `createBranchedSession(leafId){let previousSessionFile=this.sessionFile,path13=this.getBranch(leafId);`,
    newText: `createBranchedSession(leafId){/* little-coder: the extracted branch must contain full (unpruned) entries — restore the store from disk first */this._lcRehydrate();let previousSessionFile=this.sessionFile,path13=this.getBranch(leafId);`,
  },
  {
    name: "pi bundle: prepareCompaction allows compacting a window smaller than the keep budget (no minimum-size gate)",
    resolvePath: resolvePiBundleChunkFor,
    path: [
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "chunks",
    ],
    oldText: `if(messagesToSummarize.length===0&&turnPrefixMessages.length===0)return;`,
    newText: `if(messagesToSummarize.length===0&&turnPrefixMessages.length===0){/* little-coder: no minimum-size gate — when the whole post-boundary window is under the keep budget, summarize everything after the boundary and keep nothing (a firstKeptEntryId that matches no entry means "keep nothing"; context rebuilds as just the new summary, and the next compaction's boundaryStart falls back to the entry after the previous compaction, per upstream design). Fixes manual /compact on small sessions and the auto-compaction stall on small-context models where window-reserve < keepRecentTokens. */firstKeptEntryId=generateId(new Map),historyEnd=boundaryEnd;for(let i=boundaryStart;i<boundaryEnd;i++){let msg=getMessageFromEntryForCompaction(pathEntries[i]);msg&&messagesToSummarize.push(msg)}if(messagesToSummarize.length===0)return}`,
  },
];

export function isPatchApplied(current, patch) {
  if (current.includes(patch.newText)) return true;
  return (
    Array.isArray(patch.alreadyAppliedText) &&
    patch.alreadyAppliedText.every((text) => current.includes(text))
  );
}

export function applyTextPatch(current, patch) {
  if (isPatchApplied(current, patch)) return current;
  if (!current.includes(patch.oldText)) {
    throw new Error(`${patch.name}: expected text not found`);
  }
  return current.replace(patch.oldText, patch.newText);
}

/**
 * Apply all file-stub and text patches under `root` (default: cwd, i.e. the
 * project root containing node_modules). Failures are collected, not thrown:
 * a stale upstream package (text changed since the patch was written) must
 * not crash postinstall silently — instead every failure is reported.
 *
 * @param {string} [root]
 * @param {Array<{name: string, path: string[], oldText: string, newText: string, alreadyAppliedText?: string[], resolvePath?: (root: string) => string | null}>} [patches]
 * @param {Array<{name: string, path: string[], content: string}>} [fileStubs]
 * @returns {{ ok: boolean, failed: { name: string, error: Error }[], entries: { name: string, state: string, error?: string }[], summary: Record<string, number> }}
 *   `ok` is true when every patch/stub applied (or was a no-op); `failed`
 *   lists `{ name, error }` for each failure. `entries` records the final
 *   state of every patch/stub (applied | no-op | skipped-target |
 *   target-missing | failed) so the postinstall entrypoint can persist the
 *   status for later inspection (see recordPatchStatus); `summary` counts
 *   them by category.
 */
export function applyPostinstallPatches(
  root = process.cwd(),
  patches = PATCHES,
  fileStubs = FILE_STUBS,
) {
  const failed = [];
  const entries = [];

  // Apply full file stubs (e.g. tsc type stubs for generated files)
  for (const stub of fileStubs) {
    const file = join(root, ...stub.path);
    if (!existsSync(file)) {
      entries.push({ name: stub.name, state: "target-missing" });
      continue;
    }
    const current = readFileSync(file, "utf8");
    if (current === stub.content) {
      entries.push({ name: stub.name, state: "no-op" }); // already patched
      continue;
    }
    try {
      writeFileSync(file, stub.content);
      console.warn(
        `[postinstall] stubbed ${stub.path.join("/")} — provider file disabled/stubbed by little-coder postinstall (${stub.name})`,
      );
      console.log(`[postinstall] applied file stub: ${stub.name}`);
      entries.push({ name: stub.name, state: "applied" });
    } catch (e) {
      failed.push({ name: stub.name, error: e });
      entries.push({
        name: stub.name,
        state: "failed",
        error: String(e.message ?? e),
      });
    }
  }

  // Apply text patches
  for (const patch of patches) {
    const file = patch.resolvePath
      ? patch.resolvePath(root)
      : join(root, ...patch.path);
    if (!file) {
      // Dynamic target (e.g. the version-hashed pi bundle chunk) could not be
      // resolved — the package layout changed upstream. Skip + report instead
      // of patching a wrong file.
      console.warn(
        `[postinstall] patch skipped: target not found — upstream may have changed (patch: ${patch.name})`,
      );
      entries.push({ name: patch.name, state: "skipped-target" });
      continue;
    }
    if (!existsSync(file)) {
      entries.push({ name: patch.name, state: "target-missing" });
      continue;
    }
    const current = readFileSync(file, "utf8");
    let next;
    try {
      next = applyTextPatch(current, patch);
    } catch (e) {
      if (String(e.message).includes("expected text not found")) {
        // Upstream reformatted the file: the patch is skipped (failures are
        // collected, not thrown) — surface that explicitly instead of
        // letting it ride silently inside the FATAL block.
        console.warn(
          `[postinstall] patch skipped: pattern not found in ${patch.path.join("/")} — upstream may have changed; verify behavior (patch: ${patch.name})`,
        );
      }
      console.warn(`postinstall patch failed: ${e.message}`);
      failed.push({ name: patch.name, error: e });
      entries.push({
        name: patch.name,
        state: "failed",
        error: String(e.message ?? e),
      });
      continue;
    }
    if (next !== current) {
      try {
        writeFileSync(file, next);
      } catch (e) {
        failed.push({ name: patch.name, error: e });
        entries.push({
          name: patch.name,
          state: "failed",
          error: String(e.message ?? e),
        });
        continue;
      }
    }
    console.log(`[postinstall] applied: ${patch.name}`);
    entries.push({
      name: patch.name,
      state: next !== current ? "applied" : "no-op",
    });
  }

  const summary = {};
  for (const entry of entries) {
    summary[entry.state] = (summary[entry.state] ?? 0) + 1;
  }

  const ok = failed.length === 0;
  if (!ok) {
    const lines = [
      "",
      "[postinstall] FATAL: node_modules patching FAILED.",
      "The upstream package text has changed and the postinstall patch no longer",
      "matches. The installed package is likely broken — update the patch in",
      "scripts/patch-node-modules.mjs to the new upstream text.",
      "",
      `Failed patches (${failed.length}):`,
      ...failed.map(
        (f) => `  - ${f.name}: ${f.error?.message ?? String(f.error)}`,
      ),
      "",
    ];
    console.error(lines.join("\n"));
  }

  return { ok, failed, entries, summary };
}

/**
 * pi's agent dir, same convention as _shared/little-coder-settings.mjs
 * getAgentDir(): $PI_CODING_AGENT_DIR (with `~` expansion) or ~/.pi/agent.
 * Inlined here (not imported) because this script is a plain .mjs that
 * runs during `npm install`, before any extension code is loaded.
 * @returns {string}
 */
function resolveAgentDir() {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (env && env.trim().length > 0) {
    if (env === "~") return homedir();
    if (env.startsWith("~/")) return join(homedir(), env.slice(2));
    return resolve(env);
  }
  return join(homedir(), ".pi", "agent");
}

/**
 * Persist the patch-application status to the agent dir
 * (`<agentDir>/little-coder-patch-status.json`) so the applied/skipped set
 * is visible AFTER install — an upstream text change that skips a patch
 * only warns on the postinstall console at that moment, and dependent
 * features (pending-prompt outbox recovery, concurrency queueing,
 * session-store pruning) then degrade silently. The status file is what a
 * startup notice or the webui fleet view can read to say "N patches
 * skipped/failed".
 *
 * Never throws: recording is best-effort and must not fail postinstall
 * (or any caller of applyPostinstallPatches' result). One caveat found in
 * testing: if $PI_CODING_AGENT_DIR points at a location where mkdir
 * BLOCKS (observed in some containers for /proc paths), this call blocks
 * with it — a hung postinstall with a bogus agent-dir env is the diagnostic.
 *
 * @param {{ ok: boolean, failed: unknown[], entries: { name: string, state: string, error?: string }[], summary: Record<string, number> }} result
 * @param {string} [root]
 * @returns {string | null} the status file path, or null when not written
 */
export function recordPatchStatus(result, root = process.cwd()) {
  try {
    const agentDir = resolveAgentDir();
    mkdirSync(agentDir, { recursive: true });
    const status = {
      version: 1,
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      projectRoot: root,
      ok: result.ok,
      summary: result.summary,
      patches: result.entries,
    };
    const file = join(agentDir, "little-coder-patch-status.json");
    writeFileSync(file, JSON.stringify(status, null, 2) + "\n");
    const skipped =
      (result.summary["skipped-target"] ?? 0) +
      (result.summary["target-missing"] ?? 0);
    const failedCount = result.summary["failed"] ?? 0;
    if (skipped > 0 || failedCount > 0) {
      console.warn(
        `[postinstall] patch status: ${skipped} skipped, ${failedCount} failed — recorded at ${file}`,
      );
    }
    return file;
  } catch (e) {
    console.warn(
      `[postinstall] could not record patch status: ${e.message ?? e}`,
    );
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = applyPostinstallPatches();
  recordPatchStatus(result);
  if (!result.ok) process.exit(1);
}
