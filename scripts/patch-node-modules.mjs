/**
 * Postinstall: keep little-coder's runtime healthy —
 *
 *  1. Plannotator is FULLY VENDORED at vendor/plannotator (see
 *     vendor/plannotator/VENDORING.md). Every former "plannotator ..." text
 *     patch and every "tsc stub" file was converted into a direct edit of the
 *     vendored sources, so nothing here touches plannotator anymore. This
 *     script's only plannotator job is to (re)create the compatibility link
 *     node_modules/@plannotator/pi-extension -> ../vendor/plannotator
 *     (see ensurePlannotatorLink) so bare-specifier imports from our
 *     extensions/tests, the launcher's bundledPackageArgs resolution, and the
 *     compile-pi-bolt farm keep resolving the vendored package.
 *     Update tooling: node scripts/vendor-plannotator.mjs --check / --to.
 *
 *  2. The remaining patch series applies exact-text replacements to
 *     third-party packages under node_modules. Every shipped patch is
 *     required: a missing target or oldText is a loud postinstall failure,
 *     never a silent no-op. Already-applied patches remain idempotent no-ops.
 *       - pi-vcc compaction guards / resume resilience
 *       - pi-ai error classification
 *       - pi-inspect labels
 *       - vscode-jsonrpc unhandled-rejection fix
 *
 *  3. The pi runtime chunk is vendored at vendor/pi-coding-agent (see
 *     vendor/pi-coding-agent/VENDORING.md). Its 20 former exact-text patches
 *     are baked into that reviewable, formatted chunk. Postinstall copies the
 *     vendored chunk only for the known pristine, previously patched minified,
 *     or previous formatted vendored input; a new pi chunk layout/content fails
 *     loudly instead of being re-targeted.
 *
 * On every `npm install` (postinstall) all patches re-verify against the
 * installed upstream text. Optional custom patches may still skip an absent
 * target; shipped patches cannot.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  atomicWriteJson,
  atomicWriteText,
  canonicalizePath,
  isPathWithin,
} from "../.pi/extensions/_shared/atomic-write.mjs";

const PI_VENDOR_CHUNK_NAME = "chunk-JVUZSMYM.js";
const PI_VENDOR_PATCH_NAME = "pi bundle: vendored runtime chunk";
const PI_VENDOR_UPSTREAM_SHA256 =
  "3d8b2dec97ff9fe4cabef1c69899b00cb8257c625fb0f66c52f4d9914a6b4232";
const PI_VENDOR_LEGACY_PATCHED_SHA256 =
  "e777e572049ba770e7c14107c09121e4e92ab2ba7ed1eb61d6cf894bf589abc2";
// The formatted vendor copy was itself a valid postinstall input before this
// M1 edit. Accept that hash so an existing installation can advance to the
// updated vendor chunk instead of being mistaken for an unknown local edit.
const PI_VENDOR_PREVIOUS_FORMATTED_SHA256 = new Set([
  "5372be6dafc8a613d7f5a8c258ceccefb00cad1c6145664bb3fceb81395e5bc8",
  "1ab012e4ece8274d1811df4f7b80da05ed47f79a42f9a0d4a0734b1b49677a0e",
]);

/**
 * Resolve the pi-coding-agent BUNDLE chunk that contains the runtime
 * (AgentSession + InteractiveMode). The `pi` bin is `dist/bundle/cli.js`,
 * which imports a version-hashed `dist/bundle/chunks/chunk-<HASH>.js`; the
 * loose `dist/core/*.js` / `dist/modes/interactive/*.js` files are NOT the
 * TUI runtime (and can diverge from the chunk build). Patching them would be
 * dead code for the interactive mode.
 *
 * Returns the chunk path, or null when the package layout or the chunk shape
 * has changed. The anchor is the stable AgentSession error message, rather
 * than formatting-sensitive minified code, so it survives both upstream
 * minification and the Prettier-formatted vendored copy.
 */
/** @param {string} root @returns {string | null} */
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
  // This message is shared by the pristine and vendored chunks. Keep it
  // formatting-independent: the vendored copy is deliberately not minified.
  const ANCHOR =
    "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";
  let found = null;
  for (const name of readdirSync(chunksDir)) {
    if (!name.endsWith(".js")) continue;
    const file = join(chunksDir, name);
    try {
      if (readFileSync(file, "utf8").includes(ANCHOR)) {
        // Ambiguous (chunk split across files) → treat as "not found" so
        // synchronization fails loudly instead of patching the wrong file.
        if (found) return null;
        found = file;
      }
    } catch {
      // unreadable entry — ignore
    }
  }
  return found;
}

/** @param {string} text */
function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** @param {{ code?: string } | null | undefined} error */
function isMissingFsError(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

/**
 * Pin a patch/link parent to its literal path. A symlinked ancestor resolves
 * to a different canonical path and is rejected before mkdir or unlink.
 */
/** @param {string} root @param {string} file @returns {string} */
function assertSafePatchParent(root, file) {
  const absolute = resolve(file);
  const parent = dirname(absolute);
  const canonicalRoot = canonicalizePath(root);
  const canonicalParent = canonicalizePath(parent);
  if (
    canonicalRoot.invalid ||
    canonicalRoot.dangling ||
    canonicalParent.invalid ||
    canonicalParent.dangling ||
    canonicalParent.path !== parent ||
    !isPathWithin(canonicalRoot.path, canonicalParent.path)
  ) {
    throw new Error(`unsafe symlinked patch parent: ${parent}`);
  }
  return absolute;
}

/**
 * Return a regular patch target, or null when it does not exist.
 * @param {string} root @param {string} file @returns {string | null}
 */
function assertPatchTarget(root, file) {
  const absolute = assertSafePatchParent(root, file);
  let st;
  try {
    st = lstatSync(absolute);
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to patch symlinked target: ${file}`);
  }
  if (!st.isFile()) {
    throw new Error(`refusing to patch non-regular target: ${file}`);
  }
  const canonicalRoot = canonicalizePath(root);
  const canonicalTarget = canonicalizePath(absolute);
  if (
    canonicalRoot.invalid ||
    canonicalRoot.dangling ||
    canonicalTarget.invalid ||
    canonicalTarget.dangling ||
    !isPathWithin(canonicalRoot.path, canonicalTarget.path)
  ) {
    throw new Error(`patch target is outside project root: ${file}`);
  }
  return absolute;
}

/**
 * Copy the authoritative vendored pi runtime chunk into node_modules.
 *
 * The old exact-text chunk patches are gone. This synchronizer accepts the
 * pristine npm chunk, the exact minified result of the former patch series, or
 * the previous formatted vendored chunk, so an npm reinstall can be healed
 * without overwriting an unknown local edit. The filename must also match: a
 * pi bump that changes the hashed
 * chunk name is an explicit vendor-update requirement, not a silent retarget.
 *
 * @param {string} [root]
 * @param {{vendorDir?: string, vendorFile?: string, upstreamSha256?: string, legacyPatchedSha256?: string, previousFormattedSha256?: string}} [options]
 * @returns {{name: string, state: "applied"|"no-op"|"skipped-target"|"failed", file?: string, error?: string}}
 */
export function syncPiBundleChunk(root = process.cwd(), options = {}) {
  const packageDir = join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  if (!existsSync(packageDir)) {
    return { name: PI_VENDOR_PATCH_NAME, state: "skipped-target" };
  }

  const vendorDir =
    options.vendorDir ?? join(root, "vendor", "pi-coding-agent");
  const vendorFile =
    options.vendorFile ??
    join(vendorDir, "dist", "bundle", "chunks", PI_VENDOR_CHUNK_NAME);
  /** @param {string} message */
  const fail = (message) => ({
    name: PI_VENDOR_PATCH_NAME,
    state: /** @type {"failed"} */ ("failed"),
    error: message,
  });

  const target = resolvePiBundleChunk(root);
  if (!target) {
    return fail(
      `${PI_VENDOR_PATCH_NAME}: pi-coding-agent is installed, but its AgentSession bundle chunk could not be resolved; update the vendored chunk for this pi layout`,
    );
  }
  if (basename(target) !== basename(vendorFile)) {
    return fail(
      `${PI_VENDOR_PATCH_NAME}: pi chunk filename changed from ${basename(vendorFile)} to ${basename(target)}; update vendor/pi-coding-agent instead of silently re-targeting`,
    );
  }
  if (!existsSync(vendorFile)) {
    return fail(
      `${PI_VENDOR_PATCH_NAME}: vendored chunk is missing at ${vendorFile}`,
    );
  }

  let current;
  let vendored;
  try {
    assertPatchTarget(root, target);
    current = readFileSync(target, "utf8");
    vendored = readFileSync(vendorFile, "utf8");
  } catch (e) {
    return fail(
      `${PI_VENDOR_PATCH_NAME}: could not read chunk: ${e.message ?? e}`,
    );
  }
  if (current === vendored) {
    return { name: PI_VENDOR_PATCH_NAME, state: "no-op", file: target };
  }

  const currentHash = sha256Text(current);
  const upstreamHash = options.upstreamSha256 ?? PI_VENDOR_UPSTREAM_SHA256;
  const legacyHash =
    options.legacyPatchedSha256 ?? PI_VENDOR_LEGACY_PATCHED_SHA256;
  const previousFormattedHashes = new Set(
    options.previousFormattedSha256
      ? [options.previousFormattedSha256]
      : PI_VENDOR_PREVIOUS_FORMATTED_SHA256,
  );
  if (
    currentHash !== upstreamHash &&
    currentHash !== legacyHash &&
    !previousFormattedHashes.has(currentHash)
  ) {
    return fail(
      `${PI_VENDOR_PATCH_NAME}: installed chunk is neither the known pristine nor previously patched content, nor the previous formatted vendored chunk (sha256 ${currentHash}); refusing to overwrite it. Update vendor/pi-coding-agent for this pi version`,
    );
  }

  try {
    if (lstatSync(target).isSymbolicLink()) {
      return fail(
        `${PI_VENDOR_PATCH_NAME}: refusing to overwrite a symlinked chunk (${target})`,
      );
    }
    assertPatchTarget(root, target);
    atomicWriteText(target, vendored, {
      rejectSymlinkedParents: true,
      mode: statSync(target).mode & 0o777,
    });
  } catch (e) {
    return fail(
      `${PI_VENDOR_PATCH_NAME}: could not write chunk: ${e.message ?? e}`,
    );
  }
  return { name: PI_VENDOR_PATCH_NAME, state: "applied", file: target };
}

/**
 * @typedef {object} TextPatch
 * @property {string} name
 * @property {string[]} path
 * @property {string} oldText
 * @property {string} newText
 * @property {string[]} [alreadyAppliedText]
 * @property {(root: string) => string | null} [resolvePath]
 * @property {boolean} [required]
 */
/** @typedef {Omit<TextPatch, "path"> & { path?: string[] }} PatchText */
/** @type {TextPatch[]} */
export const PATCHES = [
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
].map((patch) => ({ ...patch, required: true }));

/** @param {string} current @param {PatchText} patch */
export function isPatchApplied(current, patch) {
  if (current.includes(patch.newText)) return true;
  return (
    Array.isArray(patch.alreadyAppliedText) &&
    patch.alreadyAppliedText.every((text) => current.includes(text))
  );
}

/** @param {string} current @param {PatchText} patch */
export function applyTextPatch(current, patch) {
  if (isPatchApplied(current, patch)) return current;
  if (!current.includes(patch.oldText)) {
    throw new Error(`${patch.name}: expected text not found`);
  }
  return current.replace(patch.oldText, patch.newText);
}

/**
 * Apply all text patches under `root` (default: cwd, i.e. the
 * project root containing node_modules). Failures are collected, not thrown:
 * a stale upstream package (text changed since the patch was written) must
 * not crash postinstall silently — instead every failure is reported.
 *
 * @param {string} [root]
 * @param {Array<{name: string, path: string[], oldText: string, newText: string, alreadyAppliedText?: string[], resolvePath?: (root: string) => string | null, required?: boolean}>} [patches]
 * @returns {{ ok: boolean, failed: { name: string, error: Error }[], entries: { name: string, state: string, error?: string }[], summary: Record<string, number> }}
 *   `ok` is true when every patch applied (or was a no-op); `failed`
 *   lists `{ name, error }` for each failure. `entries` records the final
 *   state of every patch (applied | no-op | skipped-target |
 *   target-missing | failed) so the postinstall entrypoint can persist the
 *   status for later inspection (see recordPatchStatus); `summary` counts
 *   them by category.
 */
export function applyPostinstallPatches(
  root = process.cwd(),
  patches = PATCHES,
) {
  const failed = [];
  const entries = [];
  /** @param {string} name @param {unknown} error */
  const failPatch = (name, error) => {
    const err = error instanceof Error ? error : new Error(String(error));
    failed.push({ name, error: err });
    entries.push({ name, state: "failed", error: err.message });
  };

  // The pi runtime is vendored, not maintained as a second exact-text patch
  // series. Only the default shipped patch run performs this synchronization;
  // hermetic tests and callers supplying their own patch list stay isolated.
  if (patches === PATCHES) {
    let vendor;
    try {
      vendor = syncPiBundleChunk(root);
    } catch (e) {
      vendor = {
        name: PI_VENDOR_PATCH_NAME,
        state: "failed",
        error: String(e.message ?? e),
      };
    }
    if (vendor.state === "failed") {
      const error = new Error(vendor.error ?? "unknown vendor sync failure");
      console.warn(`[postinstall] ${error.message}`);
      failPatch(vendor.name, error);
    } else {
      entries.push({
        name: vendor.name,
        state: vendor.state,
        ...(vendor.file ? { file: vendor.file } : {}),
      });
      console.log(`[postinstall] applied: ${vendor.name}`);
      if (vendor.state === "skipped-target") {
        console.warn(
          "[postinstall] pi bundle vendor sync skipped: pi-coding-agent is not installed",
        );
      }
    }
  }

  // Apply text patches
  for (const patch of patches) {
    let file;
    try {
      file = patch.resolvePath
        ? patch.resolvePath(root)
        : join(root, ...patch.path);
    } catch (e) {
      failPatch(patch.name, e);
      continue;
    }
    if (!file) {
      if (patch.required) {
        const error = new Error(
          `${patch.name}: required target could not be resolved`,
        );
        console.warn(`[postinstall] patch failed: ${error.message}`);
        failPatch(patch.name, error);
      } else {
        // Optional custom dynamic targets retain the historical skip behavior.
        console.warn(
          `[postinstall] patch skipped: target not found — upstream may have changed (patch: ${patch.name})`,
        );
        entries.push({ name: patch.name, state: "skipped-target" });
      }
      continue;
    }
    const requestedFile = file;
    try {
      file = assertPatchTarget(root, file);
    } catch (e) {
      failPatch(patch.name, e);
      continue;
    }
    if (file === null) {
      if (patch.required) {
        const error = new Error(
          `${patch.name}: required target file not found: ${requestedFile}`,
        );
        console.warn(`[postinstall] patch failed: ${error.message}`);
        failPatch(patch.name, error);
      } else {
        entries.push({ name: patch.name, state: "target-missing" });
      }
      continue;
    }
    let current;
    try {
      current = readFileSync(file, "utf8");
    } catch (e) {
      failPatch(patch.name, e);
      continue;
    }
    let next;
    try {
      next = applyTextPatch(current, patch);
    } catch (e) {
      if (String(e.message).includes("expected text not found")) {
        // Upstream reformatted the file: the patch is skipped (failures are
        // collected, not thrown) — surface that explicitly instead of
        // letting it ride silently inside the FATAL block.
        console.warn(
          `[postinstall] patch skipped: pattern not found in ${patch.path?.join("/") ?? file} — upstream may have changed; verify behavior (patch: ${patch.name})`,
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
        atomicWriteText(file, next, {
          rejectSymlinkedParents: true,
          mode: statSync(file).mode & 0o777,
        });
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

  /** @type {Record<string, number>} */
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
 * Plannotator is vendored at vendor/plannotator (the authoritative source —
 * see vendor/plannotator/VENDORING.md), but pi's launcher (bin/launcher-internal.mjs
 * bundledPackageArgs), scripts/compile-pi-bolt.sh, and every bare
 * "@plannotator/pi-extension/..." import from our extensions/tests still
 * resolve through node_modules/@plannotator/pi-extension. Postinstall keeps
 * that contract with a relative SYMLINK (idempotent):
 *   - link missing            -> create vendor-relative link
 *   - link points elsewhere   -> remove + recreate (warn)
 *   - link target unresolvable (dangling link, e.g. the target was moved) ->
 *     remove + recreate (warn) — the RE-LINK case, NOT an error: throwing on
 *     the unresolvable target used to return state "error" while postinstall
 *     still exited 0, leaving the planner silently broken on every later run
 *   - real directory present  -> npm installed the old dependency (stale lock
 *     / older install): warn LOUDLY that the vendor copy is authoritative;
 *     never delete a real directory automatically
 *
 * @param {string} [root] project root containing node_modules/ and vendor/
 * @returns {{ state: string, detail?: string }} for the patch-status record
 */
export function ensurePlannotatorLink(root = process.cwd()) {
  const linkPath = join(root, "node_modules", "@plannotator", "pi-extension");
  const vendorDir = join(root, "vendor", "plannotator");
  /** @param {string} msg */
  const warn = (msg) => console.warn(`[postinstall] ${msg}`);
  if (!existsSync(join(vendorDir, "package.json"))) {
    warn(
      "vendor/plannotator/package.json is missing — the vendored planner is the authoritative copy and nothing here will reinstall it; restore it (git checkout vendor/plannotator) or run node scripts/vendor-plannotator.mjs",
    );
    return { state: "vendor-missing" };
  }
  let st;
  try {
    st = lstatSync(linkPath);
  } catch {
    st = null;
  }
  try {
    if (!st) {
      assertSafePatchParent(root, linkPath);
      mkdirSync(dirname(linkPath), { recursive: true });
      assertSafePatchParent(root, linkPath);
      symlinkSync(relative(dirname(linkPath), vendorDir), linkPath);
      console.log(
        `[postinstall] linked node_modules/@plannotator/pi-extension -> ${relative(root, vendorDir)} (vendored planner)`,
      );
      return { state: "linked" };
    }
    if (st.isSymbolicLink()) {
      const target = resolve(dirname(linkPath), readlinkSync(linkPath));
      // A DANGLING link (target missing / on a moved volume) makes realpathSync
      // throw ENOENT — that is precisely the case the link exists to heal, so
      // an unresolvable target counts as "points elsewhere" (unlink + recreate)
      // instead of bailing out as state:"error" forever.
      let pointsAtVendor = false;
      try {
        pointsAtVendor = realpathSync(target) === realpathSync(vendorDir);
      } catch {
        pointsAtVendor = false;
      }
      if (pointsAtVendor) {
        return { state: "already-linked" };
      }
      warn(
        `node_modules/@plannotator/pi-extension links to ${target} (dangling or not the vendor copy) — re-pointing it to ${relative(root, vendorDir)}`,
      );
      assertSafePatchParent(root, linkPath);
      unlinkSync(linkPath);
      assertSafePatchParent(root, linkPath);
      symlinkSync(relative(dirname(linkPath), vendorDir), linkPath);
      return { state: "relinked" };
    }
    warn(
      "node_modules/@plannotator/pi-extension is a REAL DIRECTORY — plannotator is fully vendored at vendor/plannotator, which is the authoritative copy this repo runs (launcher, extensions, tests). The real directory is stale (a leftover npm install of the old dependency): remove it and re-run `node scripts/patch-node-modules.mjs` so the vendor link takes over.",
    );
    return { state: "real-dir", detail: linkPath };
  } catch (e) {
    warn(`could not ensure the plannotator vendor link: ${e?.message ?? e}`);
    return { state: "error", detail: String(e?.message ?? e) };
  }
}

/**
 * Persist the patch-application status to the agent dir/**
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
    atomicWriteJson(file, status, { rejectSymlinkedParents: true });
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
  const link = ensurePlannotatorLink();
  const result = applyPostinstallPatches();
  result.entries.push({
    name: "plannotator vendor link (node_modules/@plannotator/pi-extension -> vendor/plannotator)",
    state: link.state,
    ...(link.detail ? { error: link.detail } : {}),
  });
  result.summary[link.state] = (result.summary[link.state] ?? 0) + 1;
  recordPatchStatus(result);
  if (!result.ok) process.exit(1);
}
