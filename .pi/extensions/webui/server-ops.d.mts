// Declarations for the focused Web-UI operation registry leaf.

export interface WebUiOpEntry {
  scope: "public" | "owner" | "manager";
  handle: (...args: unknown[]) => unknown;
  direct: boolean;
  guard?: () => void;
  errorMaxLen?: number;
}

export type WebUiOpRegistry = Map<string, WebUiOpEntry>;

/** Build the child/fleet/owner/workflow operation registry from server adapters. */
export function buildOpRegistry(deps: Record<string, unknown>): WebUiOpRegistry;
