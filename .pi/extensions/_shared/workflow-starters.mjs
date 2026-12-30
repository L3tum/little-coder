/** Built-in workflow starter documents and code-node snippet palette. */

import { WORKFLOW_VERSION } from "./workflow-core.mjs";

// ---------------------------------------------------------------------------
// Starter templates + code-snippet palette
// ---------------------------------------------------------------------------

/**
 * Reference starter: research (RESEARCH subagent) → split on "-" (limit 2
 * map) → review each part (REVIEW subagent) → join. Exactly the user's
 * "split this string on -, process each part" request.
 */
export function splitReviewTemplate() {
  return {
    name: "split-review",
    description:
      "Research a target, split the findings on '-', review each part, and join the verdicts.",
    version: WORKFLOW_VERSION,
    args: {
      target: { type: "string", required: true },
    },
    nodes: {
      research: {
        type: "subagent",
        agent: "RESEARCH",
        task: "Research {{args.target}}. Return your findings as a single line of key items separated by dashes (-).",
      },
      split: {
        type: "split",
        input: "research",
        delimiter: "-",
        trim: true,
        dropEmpty: true,
      },
      review: {
        type: "subagent",
        agent: "REVIEW",
        task: "Review the following item (item {{index}} of {{count}}): {{item}}. Return a short verdict.",
      },
      join: {
        type: "join",
        input: "review",
        delimiter: "\n",
      },
    },
    edges: [
      { from: "research", to: "split", kind: "normal" },
      { from: "split", to: "review", kind: "map", limit: 2 },
      { from: "review", to: "join", kind: "normal" },
    ],
  };
}

/**
 * Starter: plan → dual parallel review → final. Demonstrates a MERGE node
 * (the `final` subagent takes BOTH reviewers as wired inputs).
 */
export function planDualReviewFinalTemplate() {
  return {
    name: "plan-dual-review-final",
    description:
      "Plan a change, run two independent reviews in parallel, and synthesize a final answer.",
    version: WORKFLOW_VERSION,
    args: {
      change: { type: "string", required: true },
    },
    nodes: {
      plan: {
        type: "subagent",
        agent: "PLAN",
        task: "Produce a concrete plan for: {{args.change}}. End with a summary line.",
      },
      reviewA: {
        type: "subagent",
        agent: "REVIEW",
        task: "Adversarially review this plan for correctness and gaps:\n\n{{plan}}",
      },
      reviewB: {
        type: "subagent",
        agent: "REVIEW-PLAN",
        task: "Review this plan for feasibility and over-engineering:\n\n{{plan}}",
      },
      final: {
        type: "subagent",
        agent: "COMPOSE",
        task: "Synthesize the final answer from the plan and both reviews.\n\nPlan:\n{{plan}}\n\nReview A:\n{{reviewA}}\n\nReview B:\n{{reviewB}}",
      },
    },
    edges: [
      { from: "plan", to: "reviewA", kind: "normal" },
      { from: "plan", to: "reviewB", kind: "normal" },
      { from: "plan", to: "final", kind: "normal" },
      { from: "reviewA", to: "final", kind: "normal" },
      { from: "reviewB", to: "final", kind: "normal" },
    ],
  };
}

/**
 * Starter: route a request by kind via a `switch` node (one code node reads
 * args.kind, the switch branches bug / feature / default onto three code
 * sinks). Demonstrates case operators + labeled outgoing edges; the
 * unchosen branches are pruned at run time (their nodes never run).
 */
export function triageTemplate() {
  return {
    name: "triage",
    description:
      "Route a request by kind: a switch branches on args.kind (bug / feature / default).",
    version: WORKFLOW_VERSION,
    args: {
      kind: { type: "string", default: "other" },
      detail: { type: "string", default: "" },
    },
    nodes: {
      read: {
        type: "code",
        code: "(ctx) => ctx.args.kind",
      },
      route: {
        type: "switch",
        input: "{{read}}",
        cases: [
          { label: "bug", equals: "bug" },
          { label: "feature", equals: "feature" },
          { label: "other", default: true },
        ],
      },
      bug: {
        type: "code",
        code: "(ctx) => 'bug: ' + ctx.args.detail",
      },
      feature: {
        type: "code",
        code: "(ctx) => 'feature: ' + ctx.args.detail",
      },
      other: {
        type: "code",
        code: "(ctx) => 'untriaged (' + ctx.inputs.read + '): ' + ctx.args.detail",
      },
    },
    edges: [
      { from: "read", to: "route", kind: "normal" },
      { from: "route", to: "bug", kind: "normal", label: "bug" },
      { from: "route", to: "feature", kind: "normal", label: "feature" },
      { from: "route", to: "other", kind: "normal", label: "other" },
    ],
  };
}

/**
 * Starter: the built-in `/deep-plan` flow expressed as a JSON graph —
 * research → draft → two sibling reviews (fan-in merge, exactly like
 * `plan-dual-review-final`) → final compose → write the spec to `plans/` →
 * notify the user. It exists to prove the JSON format covers the built-in
 * pipeline's BUILDING BLOCKS; the TS `/deep-plan`'s delivery confirmation,
 * handoff arming and respawn policy are deliberately not reproduced (see
 * docs/workflows.md — "What a JSON flow does NOT get").
 *
 * The two reviewers are SIBLING nodes, not a `map` fan-out: a map edge
 * re-runs ONE node def with a static `agent`, and only `split`/`code` may
 * source one. Sibling nodes run sequentially, in topological order.
 *
 * No `command` binding: `/deep-plan` is taken by the built-in pipeline and a
 * binding may never shadow an existing command.
 */
export function deepPlanLiteTemplate() {
  return {
    name: "deep-plan-lite",
    description:
      "Deep-plan in JSON: research, draft, two reviews, a final spec written to plans/ and announced to you.",
    version: WORKFLOW_VERSION,
    args: {
      change: { type: "string", required: true },
    },
    nodes: {
      research: {
        type: "subagent",
        agent: "RESEARCH",
        task: "Research the codebase for this change and report the files, symbols and conventions that matter. Be concrete; name files.\n\nChange: {{args.change}}",
      },
      draft: {
        type: "subagent",
        agent: "PLAN",
        task: "Draft a step-by-step implementation plan for the change, using the research below. End with the open questions.\n\nResearch:\n{{research}}",
      },
      reviewA: {
        type: "subagent",
        agent: "REVIEW",
        task: "Adversarially review this draft plan for correctness, missing steps and wrong assumptions:\n\n{{draft}}",
      },
      reviewB: {
        type: "subagent",
        agent: "REVIEW-PLAN",
        task: "Review this draft plan for feasibility, scope creep and ordering:\n\n{{draft}}",
      },
      final: {
        type: "subagent",
        agent: "COMPOSE",
        task: "Write the FINAL spec: the chosen approach and the concrete implementation steps, with both reviews' valid objections folded in. Output Markdown, starting with a `# ` title.\n\nDraft:\n{{draft}}\n\nReview A:\n{{reviewA}}\n\nReview B:\n{{reviewB}}",
      },
      spec: {
        type: "action",
        action: "write_file",
        path: "plans/deep-plan-lite.md",
        content: "{{final}}",
      },
      announce: {
        type: "action",
        action: "notify",
        message:
          "deep-plan-lite: spec written to {{spec}} — run /workflows to review it, or ask me to implement it.",
      },
    },
    edges: [
      { from: "research", to: "draft", kind: "normal" },
      { from: "draft", to: "reviewA", kind: "normal" },
      { from: "draft", to: "reviewB", kind: "normal" },
      { from: "draft", to: "final", kind: "normal" },
      { from: "reviewA", to: "final", kind: "normal" },
      { from: "reviewB", to: "final", kind: "normal" },
      { from: "final", to: "spec", kind: "normal" },
      { from: "spec", to: "announce", kind: "normal" },
    ],
  };
}

/** The bundled starter templates (id → doc). */
export function starterTemplates() {
  return {
    "split-review": splitReviewTemplate(),
    "plan-dual-review-final": planDualReviewFinalTemplate(),
    triage: triageTemplate(),
    "deep-plan-lite": deepPlanLiteTemplate(),
  };
}

/**
 * Pre-defined code-snippet palette for `code` nodes. Each body is a function
 * expression receiving `ctx` (args, inputs, and — in map mode — item/
 * index/count) and returning a string / string[] / JSON-serializable value.
 * The editor offers these as one-click snippets.
 */
export function codeSnippetPalette() {
  return [
    {
      id: "split-delimiter",
      label: "Split on delimiter",
      description: "Split ctx.inputs[<node>] on a delimiter into a string[].",
      code: "(ctx) => ctx.inputs[Object.keys(ctx.inputs)[0]].split('-').map(s => s.trim()).filter(Boolean)",
    },
    {
      id: "join",
      label: "Join inputs",
      description: "Join all wired inputs with a newline.",
      code: "(ctx) => Object.values(ctx.inputs).map(v => (Array.isArray(v) ? v.join('\\n') : v)).join('\\n')",
    },
    {
      id: "filter-lines",
      label: "Filter lines",
      description: "Keep only non-empty lines of the first input.",
      code: "(ctx) => String(Object.values(ctx.inputs)[0] ?? '').split('\\n').filter(l => l.trim().length > 0)",
    },
    {
      id: "uppercase",
      label: "Uppercase",
      description: "Uppercase the first wired input.",
      code: "(ctx) => String(Object.values(ctx.inputs)[0] ?? '').toUpperCase()",
    },
    {
      id: "map-identity",
      label: "Pass through item (map)",
      description: "In a map fan-out, return the current item unchanged.",
      code: "(ctx) => ctx.item",
    },
    {
      id: "prepend-index",
      label: "Prefix with index (map)",
      description: "In a map fan-out, prefix each item with its 1-based index.",
      code: "(ctx) => `${ctx.index + 1}. ${ctx.item}`",
    },
  ];
}
