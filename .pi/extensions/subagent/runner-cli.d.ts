export interface InheritedCliArgs {
  extensionArgs: string[];
  alwaysProxy: string[];
  fallbackModel?: string;
  fallbackThinking?: string;
  fallbackTools?: string;
  fallbackNoTools: boolean;
  /**
   * The parent's --system-prompt value (last occurrence wins, pi semantics).
   * Used as the base for the child's project-AGENTS.md dedupe guard; the
   * flag itself is still proxied to every child.
   */
  fallbackSystemPrompt?: string;
}
export function parseInheritedCliArgs(argv: string[]): InheritedCliArgs;
