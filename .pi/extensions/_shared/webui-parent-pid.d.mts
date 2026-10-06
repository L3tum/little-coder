// Type declarations for webui-parent-pid.mjs (grandparent-pid resolution
// for subagent fleet members). Sibling `.d.mts` next to the `.mjs`: under
// the repo's `moduleResolution: "bundler"`, a `./webui-parent-pid.mjs`
// import from TS resolves to this declaration (TS maps `.mjs` → `.d.mts`).

/**
 * Parse the ppid (field 4) from a /proc/<pid>/stat line. The comm field (2)
 * is parenthesized and may contain spaces/parens — the ppid is the second
 * token after the LAST `)`. Malformed lines → null. Pure (no fs/process).
 */
export function parseStatPpid(stat: string): number | null;

/**
 * The GRANDPARENT pid of this process (subagent UI grouping: the launcher
 * wrapper's ppid is the parent pi runtime), or undefined when unresolvable
 * (non-Linux, missing /proc entry, malformed stat, ppid <= 1). Memoized —
 * /proc is read at most once per process.
 */
export function subagentParentPid(): number | undefined;

/** Test hook: forget the memo so a test can observe a fresh read. */
export function __resetSubagentParentPidCache(): void;
