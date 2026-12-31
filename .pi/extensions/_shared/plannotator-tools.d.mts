export const PLAN_MODE_TOOLS: readonly string[];

export function includePlanModeTools(tools: readonly string[]): string[];

export function hasPlannotatorExtension(args: readonly unknown[]): boolean;

export function withPlanModeToolsArgv(args: readonly string[]): string[];
