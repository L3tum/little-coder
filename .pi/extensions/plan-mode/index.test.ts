import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import {
  planningModePrompt,
  SHARED_PLANNING_GUIDANCE,
} from "./planning-prompt.js";
import {
  applyTextPatch,
  isPatchApplied,
  PATCHES,
} from "../../../scripts/patch-node-modules.mjs";

describe("plan mode integration", () => {
  it("adds pi-ask-user to package directives and dependencies", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.littleCoder.packages).toContain("pi-ask-user");
    expect(pkg.dependencies["pi-ask-user"]).toBeDefined();
  });

  it("compaction reservation resolves to pi-core's 16384 default", () => {
    // We deliberately ship no `compaction` override. pi resolves
    // `settings.compaction?.reserveTokens ?? 16384` from <agentDir>/ and the
    // project's own .pi/settings.json — never from our npm-installed copy — so a
    // pin in the shipped file only steered dev runs inside this repo while
    // reading like a product default. The pi-vcc mirror patch falls back to the
    // same number; assert both sides so drift in either trips this. Full
    // rationale: docs/architecture.md ("Compaction reservation").
    const settings = JSON.parse(readFileSync(".pi/settings.json", "utf8"));
    expect(settings.compaction).toBeUndefined();

    const mirror = PATCHES.find((p: { name: string }) =>
      p.name.includes("mirrors pi-core reserveTokens"),
    );
    expect(mirror?.newText).toContain("return 16384;");

    const piCoreSettings =
      "node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js";
    if (existsSync(piCoreSettings)) {
      expect(readFileSync(piCoreSettings, "utf8")).toContain(
        "compaction?.reserveTokens ?? 16384",
      );
    }
  });

  it("shared planning prompt prefers code-aware research and evidence", () => {
    expect(SHARED_PLANNING_GUIDANCE).not.toContain("code_search");
    expect(SHARED_PLANNING_GUIDANCE).toContain("lsp");
    expect(SHARED_PLANNING_GUIDANCE).toContain("findRead");
    expect(SHARED_PLANNING_GUIDANCE).toContain("EvidenceAdd");
    expect(SHARED_PLANNING_GUIDANCE).toContain("websearch");
    expect(SHARED_PLANNING_GUIDANCE).toContain("webfetch");
  });

  it("interactive planning prompt prefers ask_user", () => {
    expect(planningModePrompt({ mode: "interactive" })).toContain("ask_user");
  });

  it("issue-agent planning prompt uses issueAgentAsk instead of ask_user", () => {
    const prompt = planningModePrompt({ mode: "issue-agent" });
    expect(prompt).toContain("issueAgentAsk");
    expect(prompt).toContain("Do not call ask_user");
  });

  it("postinstall patch makes /plan canonical and /plannotator-plan-mode a compat alias", () => {
    const patch = PATCHES.find(
      (p) => p.name === "plannotator /plan canonical command shim",
    );
    expect(patch).toBeDefined();
    const patched = applyTextPatch(patch!.oldText, patch!);
    expect(patched).toContain('registerCommand("plan"');
    expect(patched).toContain('registerCommand("plannotator-plan-mode"');
    // Both commands route through the shared handler (no duplicated logic).
    const handlerRefs = patched.match(/handler: planCommandHandler/g) ?? [];
    expect(handlerRefs).toHaveLength(2);
  });

  it("planning prompt patches drop the missing code_search tool", () => {
    const base = PATCHES.find(
      (p) => p.name === "plannotator planning prompt guidance",
    );
    const dropTool = PATCHES.find(
      (p) =>
        p.name ===
        "plannotator planning prompt guidance (drop missing code_search)",
    );
    expect(base).toBeDefined();
    expect(dropTool).toBeDefined();
    // Fresh install chain: upstream text -> base patch -> drop-tool patch,
    // leaving no code_search in the result.
    const fresh = applyTextPatch(
      applyTextPatch(base!.oldText, base!),
      dropTool!,
    );
    expect(fresh).not.toContain("code_search");
    expect(fresh).toContain("Available tools include lsp, findRead");
  });

  it("planning prompt guidance uses the literal submit tool name (no unknown template variable)", () => {
    const base = PATCHES.find(
      (p) => p.name === "plannotator planning prompt guidance",
    );
    const dropTool = PATCHES.find(
      (p) =>
        p.name ===
        "plannotator planning prompt guidance (drop missing code_search)",
    );
    const literal = PATCHES.find(
      (p) =>
        p.name ===
        "plannotator planning prompt guidance (literal submit tool name)",
    );
    expect(base).toBeDefined();
    expect(dropTool).toBeDefined();
    expect(literal).toBeDefined();
    // Fresh install chain: upstream -> base -> drop-tool -> literal name.
    const v3 = applyTextPatch(
      applyTextPatch(applyTextPatch(base!.oldText, base!), dropTool!),
      literal!,
    );
    expect(v3).not.toContain("code_search");
    expect(v3).not.toContain("${PLAN_SUBMIT_TOOL}");
    expect(v3).toContain("edit (markdown only), plannotator_submit_plan");
    // Idempotent on the final state (newText is the marker).
    expect(isPatchApplied(v3, literal!)).toBe(true);
    expect(applyTextPatch(v3, literal!)).toBe(v3);
  });

  it("planning prompt guidance matches the installed dependency", () => {
    const literal = PATCHES.find(
      (p) =>
        p.name ===
        "plannotator planning prompt guidance (literal submit tool name)",
    );
    expect(literal).toBeDefined();
    const file = literal!.path.join("/");
    if (!existsSync(file)) return; // node_modules absent (CI pruned install)
    const current = readFileSync(file, "utf8");
    expect(isPatchApplied(current, literal!)).toBe(true);
    expect(current).not.toContain("${PLAN_SUBMIT_TOOL}");
  });

  it("phase-exit patches stop plannotator re-applying the stale plan-entry model and thinking level", () => {
    const stage1 = PATCHES.find(
      (p) => p.name === "plannotator skip stale model restore on phase exit",
    );
    const stage2 = PATCHES.find(
      (p) =>
        p.name ===
        "plannotator skip stale thinking-level restore on phase exit",
    );
    expect(stage1).toBeDefined();
    expect(stage2).toBeDefined();
    // Fresh-install chain: upstream -> stage 1 -> stage 2.
    const v1 = applyTextPatch(stage1!.oldText, stage1!);
    // Stage 1: model re-apply gone, thinking level still restores.
    expect(v1).not.toContain("applyModelRef(savedState.model");
    expect(v1).toContain("pi.setThinkingLevel(savedState.thinkingLevel)");
    // Stage 2: thinking-level re-apply gone too; nothing of savedState is
    // re-applied on phase exit (the user's current model and thinking
    // level win).
    const v2 = applyTextPatch(v1, stage2!);
    expect(v2).not.toContain("applyModelRef(savedState.model");
    expect(v2).not.toContain("pi.setThinkingLevel(savedState.thinkingLevel)");
    expect(v2).toContain(
      "little-coder: intentionally do NOT re-apply savedState.model or",
    );
    // Both stages idempotent on their respective states.
    expect(isPatchApplied(v1, stage1!)).toBe(true);
    expect(isPatchApplied(v2, stage1!)).toBe(true);
    expect(isPatchApplied(v2, stage2!)).toBe(true);
    expect(applyTextPatch(v2, stage2!)).toBe(v2);
  });

  it("stale restore patches match the installed dependency", () => {
    const stage1 = PATCHES.find(
      (p) => p.name === "plannotator skip stale model restore on phase exit",
    );
    const stage2 = PATCHES.find(
      (p) =>
        p.name ===
        "plannotator skip stale thinking-level restore on phase exit",
    );
    expect(stage1).toBeDefined();
    expect(stage2).toBeDefined();
    const file = stage2!.path.join("/");
    if (!existsSync(file)) return; // node_modules absent (CI pruned install)
    const current = readFileSync(file, "utf8");
    // Installed file must be at the final state (both stages applied):
    // restoreSavedState re-applies neither the model nor the thinking level.
    expect(isPatchApplied(current, stage1!)).toBe(true);
    expect(isPatchApplied(current, stage2!)).toBe(true);
    expect(current).not.toContain("applyModelRef(savedState.model");
    expect(current).not.toContain(
      "pi.setThinkingLevel(savedState.thinkingLevel)",
    );
  });

  it("pi-vcc proactive trigger patch guards against double compaction", () => {
    const patch = PATCHES.find(
      (p) =>
        p.name ===
        "pi-vcc: proactive trigger guards against double/triple compaction",
    );
    expect(patch).toBeDefined();
    const patched = applyTextPatch(patch!.oldText, patch!);
    // Pre-flight check: don't call ctx.compact() when the branch still ends in
    // a compaction entry (the manual path would throw "Already compacted").
    expect(patched).toContain("requestCompaction");
    expect(patched).toContain(
      "skipping compaction — no new messages since the last compaction",
    );
    // All three trigger sites route through the guarded helper.
    expect(patched.match(/requestCompaction\(ctx/g)).toHaveLength(3);
    // Benign no-ops are swallowed instead of surfacing as failed compactions.
    expect(patched).toContain('msg === "Already compacted"');
  });

  it("pi-vcc proactive trigger patch matches the installed dependency", () => {
    const patch = PATCHES.find(
      (p) =>
        p.name ===
        "pi-vcc: proactive trigger guards against double/triple compaction",
    );
    expect(patch).toBeDefined();
    const file = patch!.path.join("/");
    if (!existsSync(file)) return; // node_modules absent (CI pruned install)
    const current = readFileSync(file, "utf8");
    // The patch may have been superseded by later patches inserting text
    // inside its newText — the applicator's idempotency check is the right
    // way to assert the patch is present.
    expect(isPatchApplied(current, patch!)).toBe(true);
  });

  it("pi-vcc defers to pi-core when pi-core will compact on agent_end", () => {
    const patch = PATCHES.find(
      (p) =>
        p.name ===
        "pi-vcc: proactive trigger defers to pi-core threshold compaction",
    );
    expect(patch).toBeDefined();
    const patched = applyTextPatch(patch!.oldText, patch!);
    expect(patched).toContain("pi-core runs its own threshold check");
    expect(patched).toContain("readPiCoreReserveTokens(cwd)");
    expect(patched).toContain('source === "auto"');

    // Also verify the supporting patches apply on top of the main patch.
    const helper = PATCHES.find(
      (p) =>
        p.name === "pi-vcc: proactive threshold mirrors pi-core reserveTokens",
    );
    expect(helper).toBeDefined();
    const withHelper = applyTextPatch(helper!.oldText, helper!);
    expect(withHelper).toContain("const readPiCoreReserveTokens");
    expect(withHelper).toContain("return 16384;");
  });

  it("pi-vcc deferred resume swallows a stale extension ctx", () => {
    const patch = PATCHES.find(
      (p) =>
        p.name ===
        "pi-vcc: make deferred invisible continue resilient to stale ctx",
    );
    expect(patch).toBeDefined();
    const patched = applyTextPatch(patch!.oldText, patch!);
    // The resume body is wrapped in a try/catch so a stale ctx (session
    // replaced/reloaded after scheduling) is a silent no-op, not a crash.
    expect(patched).toContain("setImmediate(() => {");
    expect(patched).toContain("try {");
    expect(patched).toContain("ctx is stale");
    expect(patched).toContain("} catch {");
    expect(patched).toContain("triggerInvisibleContinue(pi);");
  });
});
