import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  planningModePrompt,
  SHARED_PLANNING_GUIDANCE,
} from "../_shared/planning-prompt.js";
import {
  applyTextPatch,
  isPatchApplied,
  PATCHES,
  // @ts-expect-error -- untyped JavaScript test fixture
} from "../../../scripts/patch-node-modules.mjs";
// @ts-expect-error -- untyped JavaScript test fixture
import { getVendorPatches } from "../../../scripts/vendor-plannotator.mjs";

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

  // plannotator is FULLY VENDORED at vendor/plannotator (the old postinstall
  // patches became baked-in source edits — vendor/plannotator/VENDORING.md).
  // These are the same contracts, re-anchored from PATCHES onto the vendor
  // copy itself.
  const vendorDir = "vendor/plannotator";
  const vendorIndex = () => readFileSync(join(vendorDir, "index.ts"), "utf8");
  const vendorManifestJson = () =>
    readFileSync(join(vendorDir, "plannotator.json"), "utf8");

  it("vendored plannotator keeps /plan canonical and /plannotator-plan-mode a compat alias", () => {
    const text = vendorIndex();
    expect(text).toContain('registerCommand("plan"');
    expect(text).toContain('registerCommand("plannotator-plan-mode"');
    // Both commands route through the shared handler (no duplicated logic).
    const handlerRefs = text.match(/handler: planCommandHandler/g) ?? [];
    expect(handlerRefs).toHaveLength(2);
  });

  it("vendored planning prompt guidance drops the missing code_search tool", () => {
    const manifest = vendorManifestJson();
    expect(manifest).not.toContain("code_search");
    expect(manifest).toContain("Available tools include lsp, findRead");
  });

  it("vendored planning prompt guidance uses the literal submit tool name (no unknown template variable)", () => {
    const manifest = vendorManifestJson();
    expect(manifest).not.toContain("${PLAN_SUBMIT_TOOL}");
    expect(manifest).toContain("edit (markdown only), plannotator_submit_plan");
  });

  it("vendored phase-exit restore stops re-applying the stale plan-entry model and thinking level", () => {
    const text = vendorIndex();
    // The user's current model and thinking level win on plan-phase exit:
    // restoreSavedState re-applies neither.
    expect(text).not.toContain("applyModelRef(savedState.model");
    expect(text).not.toContain("pi.setThinkingLevel(savedState.thinkingLevel)");
    expect(text).toContain(
      "little-coder: intentionally do NOT re-apply savedState.model or",
    );
  });

  it("the vendor local-edit ledger is exactly the edits documented in VENDORING.md", () => {
    // getVendorPatches diffs the vendor tree against UPSTREAM-SHA256SUMS:
    // every baked-in upstream patch shows up as a locally edited file. A
    // vendor refresh that silently loses an edit (or a stray local edit)
    // drifts this list.
    expect(getVendorPatches(vendorDir).map((p: any) => p.path)).toEqual([
      "generated/ai/providers/claude-agent-sdk.ts",
      "generated/ai/providers/opencode-sdk.ts",
      "generated/html-to-markdown.ts",
      "index.ts",
      "package.json",
      "plannotator-browser.ts",
      "plannotator.json",
      "server/jj-runtime.test.ts",
      "server/vcs.ts",
    ]);
  });

  it("tsc stubs for optional upstream provider SDKs stay minimal", () => {
    // Upstream ships source importing SDKs we do not install; the vendor copy
    // replaces those files with 3-line stubs so npm run typecheck passes
    // (providers unused by little-coder). Stubs growing past stub size means
    // they are being restored to broken upstream source. The HTML converter is
    // intentionally not a stub: it has a bounded, tested local fallback.
    for (const rel of [
      "generated/ai/providers/claude-agent-sdk.ts",
      "generated/ai/providers/opencode-sdk.ts",
    ]) {
      const text = readFileSync(join(vendorDir, rel), "utf8");
      expect(text.length).toBeLessThan(200);
      expect(text).toContain("as any");
    }
  });

  it("every bare specifier the vendored code imports is a direct dependency", () => {
    // The vendor tree resolves bare imports by walking up to the root
    // node_modules in this repo — but a PUBLISHED install resolves them from
    // installed dependencies (npm pack drops nested node_modules), and tsc
    // resolves all of them through the postinstall link. Anything upstream's
    // code imports that is not a direct dependency breaks silently there.
    const deps = Object.keys(
      JSON.parse(readFileSync("package.json", "utf8")).dependencies,
    );
    for (const spec of [
      "@pierre/diffs",
      "@plannotator/webtui",
      "chokidar",
      "diff",
      "parse5",
    ]) {
      expect(deps).toContain(spec);
    }
    // and the removed npm dependency stays removed (vendor is authoritative):
    expect(deps).not.toContain("@plannotator/pi-extension");
  });

  it("pi-vcc proactive trigger patch guards against double compaction", () => {
    const patch = PATCHES.find(
      (p: any) =>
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
      (p: any) =>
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
      (p: any) =>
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
      (p: any) =>
        p.name === "pi-vcc: proactive threshold mirrors pi-core reserveTokens",
    );
    expect(helper).toBeDefined();
    const withHelper = applyTextPatch(helper!.oldText, helper!);
    expect(withHelper).toContain("const readPiCoreReserveTokens");
    expect(withHelper).toContain("return 16384;");
  });

  it("pi-vcc deferred resume swallows a stale extension ctx", () => {
    const patch = PATCHES.find(
      (p: any) =>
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
