import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as barrel from "./workflow-def.mjs";
import * as core from "./workflow-core.mjs";
import * as validation from "./workflow-validation.mjs";
import * as storage from "./workflow-storage.mjs";
import * as starters from "./workflow-starters.mjs";

const PUBLIC_EXPORTS = [
  "ACTION_KINDS",
  "DEFAULT_CODE_NODE_TIMEOUT_MS",
  "DEFAULT_MAX_FAN_OUT",
  "DEFAULT_MAX_SUBAGENTS_PER_RUN",
  "MAX_WORKFLOW_NODES",
  "NODE_TYPES",
  "WORKFLOW_BINDING_NAME_RE",
  "WORKFLOW_NAME_RE",
  "WORKFLOW_VERSION",
  "codeSnippetPalette",
  "deepPlanLiteTemplate",
  "deleteWorkflow",
  "desugarIf",
  "isValidWorkflowName",
  "joinValue",
  "listWorkflows",
  "listWorkflowsWithDocs",
  "loadWorkflow",
  "loadWorkflowWithScope",
  "parseWorkflowArgs",
  "planDualReviewFinalTemplate",
  "renderTemplate",
  "sanitizeWorkflowName",
  "saveWorkflow",
  "splitReviewTemplate",
  "splitValue",
  "starterTemplates",
  "triageTemplate",
  "unknownTemplateRefs",
  "validateWorkflow",
  "workflowScope",
  "workflowsDirs",
].sort();

/** @type {string[]} */
const temporaryRoots = [];
const previousOverride = process.env.LITTLE_CODER_WORKFLOWS_DIR;

afterEach(() => {
  if (previousOverride === undefined)
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
  else process.env.LITTLE_CODER_WORKFLOWS_DIR = previousOverride;
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

describe("workflow-def leaf boundaries", () => {
  it("preserves the exact public barrel and every leaf implementation", () => {
    expect(Object.keys(barrel).sort()).toEqual(PUBLIC_EXPORTS);
    const leaves = /** @type {Array<Record<string, unknown>>} */ ([
      core,
      validation,
      storage,
      starters,
    ]);
    const barrelRecord = /** @type {Record<string, unknown>} */ (barrel);
    for (const name of PUBLIC_EXPORTS) {
      const providers = leaves.filter((leaf) => name in leaf);
      expect(providers, `${name} has one implementation leaf`).toHaveLength(1);
      expect(barrelRecord[name]).toBe(providers[0][name]);
    }
  });

  it("renders, parses, and validates through the pure core/validation leaves", () => {
    expect(
      core.renderTemplate("{{args.x}}/{{node}}", {
        args: { x: "ok" },
        inputs: { node: ["a", "b"] },
      }),
    ).toEqual({ ok: true, text: "ok/a\nb" });
    expect(core.parseWorkflowArgs("hello world", ["message"]).args).toEqual({
      message: "hello world",
    });
    const result = validation.validateWorkflow({
      name: "leaf-validation",
      version: 1,
      nodes: { emit: { type: "code", code: "(ctx) => 'ok'" } },
      edges: [],
    });
    expect(result.ok).toBe(true);
  });

  it("round-trips storage through the storage leaf", () => {
    const root = mkdtempSync(join(tmpdir(), "lc-workflow-storage-leaf-"));
    temporaryRoots.push(root);
    process.env.LITTLE_CODER_WORKFLOWS_DIR = root;
    const doc = {
      name: "leaf-storage",
      version: 1,
      nodes: {},
      edges: [],
    };

    expect(storage.saveWorkflow("/unused", doc, "project").ok).toBe(true);
    expect(storage.loadWorkflow("/unused", doc.name)).toEqual(doc);
    expect(storage.listWorkflowsWithDocs("/unused")).toEqual([
      { name: doc.name, scope: "project", doc },
    ]);
    expect(storage.deleteWorkflow("/unused", doc.name, "project")).toEqual({
      ok: true,
    });
  });

  it("builds starter documents through the starter leaf", () => {
    const templates = starters.starterTemplates();
    expect(Object.keys(templates).sort()).toEqual([
      "deep-plan-lite",
      "plan-dual-review-final",
      "split-review",
      "triage",
    ]);
    for (const doc of Object.values(templates))
      expect(doc.version).toBe(core.WORKFLOW_VERSION);
    expect(starters.codeSnippetPalette().length).toBeGreaterThan(0);
  });
});
