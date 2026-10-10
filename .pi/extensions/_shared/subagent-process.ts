/**
 * True in a subagent child process (a full pi process spawned by the
 * subagent runner — same cwd, same bundled extensions). The runner sets
 * BOTH markers on spawn (see subagent/runner.ts child env:
 * PI_SUBAGENT_DEPTH + LITTLE_CODER_SUBAGENT), so either one suffices; the
 * launcher's own subagentMode check uses the same OR (bin/little-coder.mjs).
 */
export function isSubagentProcess(): boolean {
  return Boolean(
    process.env.LITTLE_CODER_SUBAGENT || process.env.PI_SUBAGENT_DEPTH,
  );
}
