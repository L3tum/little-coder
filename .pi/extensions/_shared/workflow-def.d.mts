// Public declarations for workflow-def.mjs. Signatures and data contracts
// live beside their focused runtime leaves; these explicit re-exports keep
// every original importer and type name unchanged.

export {
  ACTION_KINDS,
  DEFAULT_CODE_NODE_TIMEOUT_MS,
  DEFAULT_MAX_FAN_OUT,
  DEFAULT_MAX_SUBAGENTS_PER_RUN,
  MAX_WORKFLOW_NODES,
  NODE_TYPES,
  WORKFLOW_BINDING_NAME_RE,
  WORKFLOW_NAME_RE,
  WORKFLOW_VERSION,
  isValidWorkflowName,
  joinValue,
  parseWorkflowArgs,
  renderTemplate,
  sanitizeWorkflowName,
  splitValue,
  unknownTemplateRefs,
} from "./workflow-core.mjs";
export type { TemplateCtx, TemplateRenderResult } from "./workflow-core.mjs";

export { desugarIf, validateWorkflow } from "./workflow-validation.mjs";
export type { WorkflowValidationResult } from "./workflow-validation.mjs";

export {
  deleteWorkflow,
  listWorkflows,
  listWorkflowsWithDocs,
  loadWorkflow,
  loadWorkflowWithScope,
  saveWorkflow,
  workflowScope,
  workflowsDirs,
} from "./workflow-storage.mjs";
export type { WorkflowDirs, WorkflowScope } from "./workflow-storage.mjs";

export {
  codeSnippetPalette,
  deepPlanLiteTemplate,
  planDualReviewFinalTemplate,
  splitReviewTemplate,
  starterTemplates,
  triageTemplate,
} from "./workflow-starters.mjs";
export type { CodeSnippet } from "./workflow-starters.mjs";
