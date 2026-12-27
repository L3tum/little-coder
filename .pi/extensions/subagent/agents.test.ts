import { describe, expect, it } from "vitest";
import {
  builtInLittleCoderAgents,
  findAgentByName,
  validateBuiltInAgents,
} from "../_shared/delegation/agents.js";

describe("built-in agents", () => {
  it("all built-in agents have required fields", () => {
    expect(() => validateBuiltInAgents()).not.toThrow();
  });

  it("includes all expected built-in agents with unique names", () => {
    const agents = builtInLittleCoderAgents();
    const names = agents.map((a) => a.name);
    // mergeAgents dedupes by name — a duplicate would silently collapse an agent,
    // so the names must be unique.
    expect(new Set(names).size).toBe(agents.length);
    // Core agents
    expect(names).toContain("PLAN");
    expect(names).toContain("EXECUTION");
    expect(names).toContain("REVIEW");
    expect(names).toContain("EXPLORE");
    // Deep plan phase agents
    expect(names).toContain("RESEARCH");
    expect(names).toContain("COMPOSE");
    expect(names).toContain("REVIEW-PLAN");
    expect(names).toContain("REVIEW-PLAN-PONYTAIL");
    expect(names).toContain("REVIEW-SYNTHESIS");
    // Themed review agents (REVIEW-EXPLORE is the Phase-0 context scout the
    // themed pipeline runs before the fan-out)
    expect(names).toContain("REVIEW-EXPLORE");
    expect(names).toContain("REVIEW-SECURITY");
    expect(names).toContain("REVIEW-ARCHITECTURE");
    expect(names).toContain("REVIEW-TESTS");
    expect(names).toContain("REVIEW-BUGS");
    expect(names).toContain("REVIEW-PERFORMANCE");
    // Slop pair (REVIEW-SLOP detects, DESLOPPIFY fixes)
    expect(names).toContain("REVIEW-SLOP");
    expect(names).toContain("DESLOPPIFY");
    // Documentation agents (README pair + llm.txt writer)
    expect(names).toContain("README-REVIEWER");
    expect(names).toContain("README-WRITER");
    expect(names).toContain("LLM-TXT-WRITER");
    // Ralph loop verdict agents (ralph-loop extension spawns these)
    expect(names).toContain("RALPH-EVALUATOR");
    expect(names).toContain("RALPH-SUMMARIZER");
  });

  it("ralph loop agents are read-only with no bash (judge/report writers never mutate)", () => {
    const agents = builtInLittleCoderAgents();
    for (const name of ["RALPH-EVALUATOR", "RALPH-SUMMARIZER"]) {
      const agent = agents.find((a) => a.name === name);
      expect(agent).toBeDefined();
      expect(agent!.tools).toEqual([
        "read",
        "findRead",
        "glob",
        "grep",
        "lsp",
        "websearch",
        "webfetch",
        "tools",
        "EvidenceAdd",
        "EvidenceList",
      ]);
      expect(agent!.tools).not.toContain("bash");
      expect(agent!.tools).not.toContain("write");
      expect(agent!.tools).not.toContain("edit");
    }
    const evaluator = agents.find((a) => a.name === "RALPH-EVALUATOR");
    expect(evaluator!.thinking).toBe("medium");
    expect(evaluator!.systemPrompt).toContain('{"verdict":"pass" or "fail"');
    const summarizer = agents.find((a) => a.name === "RALPH-SUMMARIZER");
    expect(summarizer!.thinking).toBe("low");
  });

  it("themed review agents have read-only tools", () => {
    const agents = builtInLittleCoderAgents();
    for (const name of [
      "REVIEW-SECURITY",
      "REVIEW-ARCHITECTURE",
      "REVIEW-TESTS",
      "REVIEW-BUGS",
      "REVIEW-PERFORMANCE",
      "REVIEW-LINTING",
      "REVIEW-PONYTAIL",
      "REVIEW-SLOP",
      "README-REVIEWER",
      "REVIEW-SYNTHESIS",
    ]) {
      const agent = agents.find((a) => a.name === name);
      expect(agent).toBeDefined();
      // Should have read tools
      expect(agent!.tools).toContain("read");
      // Web tools: reviewers may need external docs/upstream references
      expect(agent!.tools).toContain("websearch");
      expect(agent!.tools).toContain("webfetch");
      // The prompts tell the model to call `tools` when unsure
      expect(agent!.tools).toContain("tools");
      // Should NOT have write/edit tools (read-only reviewers)
      expect(agent!.tools).not.toContain("write");
      expect(agent!.tools).not.toContain("edit");
    }
  });

  it("REVIEW-EXPLORE pins REVIEW_TOOLS (read-only + bash for git) and low thinking", () => {
    const agents = builtInLittleCoderAgents();
    const explore = agents.find((a) => a.name === "REVIEW-EXPLORE");
    expect(explore).toBeDefined();
    // bash is for read-only git inspection (log/diff/show) — the prompt
    // forbids mutating git, so the agent stays read-only in effect.
    expect(explore!.tools).toEqual([
      "read",
      "findRead",
      "glob",
      "grep",
      "lsp",
      "websearch",
      "webfetch",
      "tools",
      "EvidenceAdd",
      "EvidenceList",
      "bash",
    ]);
    expect(explore!.thinking).toBe("low");
    expect(explore!.systemPrompt).toContain("Codebase Orientation Report");
    expect(explore!.systemPrompt).toContain("Relevant git history");
  });

  it("PLAN agent has high thinking and planning tools", () => {
    const agents = builtInLittleCoderAgents();
    const plan = agents.find((a) => a.name === "PLAN");
    expect(plan).toBeDefined();
    expect(plan!.thinking).toBe("high");
    expect(plan!.tools).not.toContain("code_search");
    expect(plan!.tools).toContain("websearch");
    expect(plan!.tools).toContain("webfetch");
    expect(plan!.tools).toContain("tools");
  });

  it("slop pair: DESLOPPIFY has no tools field and neither new agent pins thinking", () => {
    const agents = builtInLittleCoderAgents();
    const fixer = agents.find((a) => a.name === "DESLOPPIFY");
    const detector = agents.find((a) => a.name === "REVIEW-SLOP");
    expect(fixer).toBeDefined();
    expect(detector).toBeDefined();
    // Lock the review/fix boundary: the fixer must inherit the parent's tools
    // (no tools field). If someone later gives it a tools field it silently
    // loses edit/write — this fails loudly instead.
    expect(fixer!.tools).toBeUndefined();
    // Lock the catalog default as UNSET so the override chain (the
    // /subagent-thinking settings, then the parent --thinking flag) owns the
    // effective level. A later pinned "medium" would silently shadow it.
    expect(fixer!.thinking).toBeUndefined();
    expect(detector!.thinking).toBeUndefined();
    // The detector half is read-only (tools pinned by the containment test
    // above) but must NOT have a thinking pin either.
    expect(detector!.tools).not.toContain("write");
    expect(detector!.tools).not.toContain("edit");
  });

  it("README-REVIEWER pins the plain read-only set (NO bash), no thinking pin", () => {
    const agents = builtInLittleCoderAgents();
    const reviewer = agents.find((a) => a.name === "README-REVIEWER");
    expect(reviewer).toBeDefined();
    // The reviewer's input is the repository's README.md — attacker-
    // controllable content — so it gets READ_ONLY_TOOLS WITHOUT bash
    // (REVIEW_TOOLS' bash is for code reviewers; the README reviewer
    // verifies by reading files, never by executing commands).
    expect(reviewer!.tools).toEqual([
      "read",
      "findRead",
      "glob",
      "grep",
      "lsp",
      "websearch",
      "webfetch",
      "tools",
      "EvidenceAdd",
      "EvidenceList",
    ]);
    expect(reviewer!.tools).not.toContain("bash");
    expect(reviewer!.thinking).toBeUndefined();
    // Machine-readable report tail, same contract as REVIEW-SLOP
    expect(reviewer!.systemPrompt).toContain("README Review Report");
    expect(reviewer!.systemPrompt).toContain("Findings: <count>");
    // The signature pitfall this reviewer exists for
    expect(reviewer!.systemPrompt).toContain("It's not X, it's Y");
  });

  it("doc writers: README-WRITER pins a work set (pipeline-spawned, unattended), LLM-TXT-WRITER inherits tools", () => {
    const agents = builtInLittleCoderAgents();
    const writer = agents.find((a) => a.name === "README-WRITER")!;
    // Pipeline-spawned and unattended: a pinned work set instead of
    // inheriting the parent session's full tool configuration — read/locate
    // (read, findRead, glob, grep), apply findings (edit/write), verify
    // commands against the repo (bash). No web tools: the README writer
    // works from the repo, not the web.
    expect(writer.tools).toEqual([
      "read",
      "findRead",
      "glob",
      "grep",
      "edit",
      "write",
      "bash",
    ]);
    expect(writer.thinking).toBeUndefined();
    // User-invoked catalog agent (NOT pipeline-spawned): inherits the
    // parent session's tool config — the same explicit-delegation trust
    // model as EXECUTION (a user who names the agent names the tools it
    // gets), so it keeps NO tools field.
    const llmTxt = agents.find((a) => a.name === "LLM-TXT-WRITER")!;
    expect(llmTxt.tools).toBeUndefined();
    expect(llmTxt.thinking).toBeUndefined();
    // Consumer contract: applies README-REVIEWER findings, stops when empty
    expect(writer.systemPrompt).toContain("no findings to fix");
    expect(writer.systemPrompt).toContain("Ground truth first");
    expect(llmTxt.systemPrompt).toContain("llmstxt.org");
    expect(llmTxt.systemPrompt).toContain("Never invent links");
    expect(llmTxt.systemPrompt).toContain("repo root");
  });

  it("all four slop/README prompts pin the review-round-speak cleanup", () => {
    const agents = builtInLittleCoderAgents();
    // REVIEW-SLOP detects review-round references like any other finding and
    // stays read-only (reports the rewrite, never applies it).
    const slop = agents.find((a) => a.name === "REVIEW-SLOP")!;
    expect(slop.systemPrompt).toContain(
      "Review-round references in human-facing text",
    );
    expect(slop.systemPrompt).toContain("never reword a commit yourself");
    // DESLOPPIFY carries the matching fix rule with the pushed-history guard.
    const fixer = agents.find((a) => a.name === "DESLOPPIFY")!;
    expect(fixer.systemPrompt).toContain("Review-round rewrites");
    expect(fixer.systemPrompt).toContain("NEVER touch pushed history");
    expect(fixer.systemPrompt).toContain("git log @{u}..HEAD");
    // …and the git-surgery GATE: the rule grants amend/reword, so the clean
    // tree, the absent in-progress merge/rebase, the never-amend-AND-rebase
    // rule and the no-upstream → report path are part of the contract, not
    // implied vibes (a prompt without them lets a review phase rewrite the
    // middle of a dirty tree it was never given).
    expect(fixer.systemPrompt).toContain("git status --porcelain");
    expect(fixer.systemPrompt).toContain("require it EMPTY");
    expect(fixer.systemPrompt).toContain(".git/MERGE_HEAD");
    expect(fixer.systemPrompt).toContain("NEVER both an amend AND a rebase");
    expect(fixer.systemPrompt).toContain("in doubt → report");
    // README-REVIEWER flags the same tell in README/docs notes; README-WRITER
    // refuses to author it and rewrites flagged instances.
    const reviewer = agents.find((a) => a.name === "README-REVIEWER")!;
    expect(reviewer.systemPrompt).toContain("Review-round references");
    expect(reviewer.systemPrompt).toContain("per review round N");
    const writer = agents.find((a) => a.name === "README-WRITER")!;
    expect(writer.systemPrompt).toContain("Review-round references");
    expect(writer.systemPrompt).toContain("Never author such phrasing");
  });
});

describe("deep plan phase agents", () => {
  it("has RESEARCH agent with medium thinking and evidence tools (Phase 1)", () => {
    const agents = builtInLittleCoderAgents();
    const research = agents.find((a) => a.name === "RESEARCH");
    expect(research).toBeDefined();
    expect(research!.thinking).toBe("medium");
    expect(research!.tools).not.toContain("code_search");
    expect(research!.tools).toContain("EvidenceAdd");
    expect(research!.tools).toContain("websearch");
    expect(research!.tools).toContain("webfetch");
    expect(research!.tools).toContain("tools");
    expect(research!.systemPrompt).toContain("Deep Plan — Research Phase");
    expect(research!.systemPrompt).toContain("Phase 1");
  });

  it("has COMPOSE agent with medium thinking and specification prompt (dual DRAFT/FINAL role)", () => {
    const agents = builtInLittleCoderAgents();
    const compose = agents.find((a) => a.name === "COMPOSE");
    expect(compose).toBeDefined();
    expect(compose!.thinking).toBe("medium");
    expect(compose!.systemPrompt).toContain("Deep Plan — Compose Phase");
    expect(compose!.systemPrompt).toContain("You run");
    expect(compose!.systemPrompt).toContain("twice in the pipeline");
    expect(compose!.systemPrompt).toContain("Implementation Steps");
    // Concise template: checkbox steps, plain-language Overview, no Context section
    expect(compose!.systemPrompt).toContain("- [ ] **Short headline**");
    expect(compose!.systemPrompt).toContain("## Overview");
    expect(compose!.systemPrompt).not.toContain("## Context");
    // Dual role keyed on the explicit DRAFT/FINAL word in the task
    expect(compose!.systemPrompt).toContain("DRAFT");
    expect(compose!.systemPrompt).toContain("FINAL");
    // The prompt tells the model to call `tools` when unsure
    expect(compose!.tools).toContain("tools");
  });

  it("has REVIEW-PLAN agent with high thinking for adversarial review (Phase 3)", () => {
    const agents = builtInLittleCoderAgents();
    const reviewPlan = agents.find((a) => a.name === "REVIEW-PLAN");
    expect(reviewPlan).toBeDefined();
    expect(reviewPlan!.thinking).toBe("high");
    expect(reviewPlan!.tools).toContain("read");
    expect(reviewPlan!.tools).not.toContain("code_search");
    expect(reviewPlan!.tools).toContain("EvidenceAdd");
    expect(reviewPlan!.tools).toContain("EvidenceList");
    expect(reviewPlan!.systemPrompt).toContain("Deep Plan — Review Phase");
    expect(reviewPlan!.systemPrompt).toContain("Phase 3");
    expect(reviewPlan!.systemPrompt).toContain("Verify code references");
    expect(reviewPlan!.systemPrompt).toContain("Confidence Rating");
    // Phase 3 is a parallel review, no longer the final phase
    expect(reviewPlan!.systemPrompt).not.toContain("final phase");
  });

  it("has REVIEW-PLAN-PONYTAIL agent for lazy-engineering plan review (Phase 3, parallel)", () => {
    const agents = builtInLittleCoderAgents();
    const ponytail = agents.find((a) => a.name === "REVIEW-PLAN-PONYTAIL");
    expect(ponytail).toBeDefined();
    expect(ponytail!.thinking).toBe("medium");
    expect(ponytail!.tools).toContain("read");
    expect(ponytail!.tools).not.toContain("code_search");
    expect(ponytail!.tools).toContain("EvidenceAdd");
    expect(ponytail!.tools).toContain("EvidenceList");
    // Read-only plan reviewer — no bash, no write/edit
    expect(ponytail!.tools).not.toContain("bash");
    expect(ponytail!.tools).not.toContain("write");
    expect(ponytail!.tools).not.toContain("edit");
    expect(ponytail!.systemPrompt).toContain("Plan Ponytail Review Report");
    expect(ponytail!.systemPrompt).toContain("DELETE");
    expect(ponytail!.systemPrompt).toContain("SIMPLIFY");
    expect(ponytail!.systemPrompt).toContain("NOTE");
    expect(ponytail!.systemPrompt).toContain("Verdict");
    // Defers fact-checking to REVIEW-PLAN
    expect(ponytail!.systemPrompt).toContain("REVIEW-PLAN");
  });

  it("read-only agents share the same read-only tool list", () => {
    const agents = builtInLittleCoderAgents();
    const readOnly = ["EXPLORE", "REVIEW-PLAN", "REVIEW-PLAN-PONYTAIL"].map(
      (name) => agents.find((a) => a.name === name)!.tools!,
    );
    // Exact match by VALUE — a stray 11th tool (e.g. bash) must fail this test,
    // while each agent keeps its own array (no shared reference to mutate).
    for (const tools of readOnly) {
      expect(tools).toEqual([
        "read",
        "findRead",
        "glob",
        "grep",
        "lsp",
        "websearch",
        "webfetch",
        "tools",
        "EvidenceAdd",
        "EvidenceList",
      ]);
    }
  });

  it("phase agents are read-only (no write/edit tools)", () => {
    const agents = builtInLittleCoderAgents();
    for (const name of [
      "RESEARCH",
      "COMPOSE",
      "REVIEW-PLAN",
      "REVIEW-PLAN-PONYTAIL",
    ]) {
      const agent = agents.find((a) => a.name === name);
      expect(agent).toBeDefined();
      expect(agent!.tools).not.toContain("write");
      expect(agent!.tools).not.toContain("edit");
    }
  });
});

describe("findAgentByName", () => {
  const agents = builtInLittleCoderAgents();

  it("resolves an exact match", () => {
    expect(findAgentByName(agents, "EXECUTION")?.name).toBe("EXECUTION");
  });

  it("resolves a case variant via ToUpper (the small-model 'execution' case)", () => {
    expect(findAgentByName(agents, "execution")?.name).toBe("EXECUTION");
    expect(findAgentByName(agents, "Execution")?.name).toBe("EXECUTION");
    expect(findAgentByName(agents, "research")?.name).toBe("RESEARCH");
    expect(findAgentByName(agents, "review-plan")?.name).toBe("REVIEW-PLAN");
  });

  it("resolves lowercase custom (non-built-in) agent names too", () => {
    const custom = [
      ...agents,
      {
        name: "explorer",
        description: "test",
        systemPrompt: "",
        source: "user" as const,
        filePath: "/tmp/explorer.md",
      },
    ];
    // The starter agent's lowercase name must survive the lookup unchanged.
    expect(findAgentByName(custom, "explorer")?.name).toBe("explorer");
    expect(findAgentByName(custom, "EXPLORER")?.name).toBe("explorer");
  });

  it("prefers an exact match when a case variant coexists", () => {
    const both = [
      ...agents,
      {
        name: "execution",
        description: "lowercase twin",
        systemPrompt: "",
        source: "user" as const,
        filePath: "/tmp/execution.md",
      },
    ];
    // Exact-first keeps today's behavior for case-distinct duplicates.
    expect(findAgentByName(both, "execution")?.description).toBe(
      "lowercase twin",
    );
    expect(findAgentByName(both, "EXECUTION")?.name).toBe("EXECUTION");
  });

  it("returns undefined for an unknown name", () => {
    expect(findAgentByName(agents, "NOPE")).toBeUndefined();
    expect(findAgentByName(agents, "nope")).toBeUndefined();
  });
});
