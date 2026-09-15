// Shared slash-command palette metadata (P3).
//
// The web UI shows each surface's command palette in two groups:
//   - "control"  — extension / prompt / skill commands, obtainable at runtime
//                  via `getCommands()` (or the child's RPC `get_commands`).
//                  These can be driven from the web via a prompt.
//   - "terminal" — the TUI's BUILTIN commands. They cannot be driven from the
//                  web in v1 (no in-process dispatch for builtins), so they
//                  are DISPLAY-ONLY ("use the terminal for these"). A subset
//                  (model/thinking/tools/rename/compact/stop) is ALSO exposed
//                  as first-class controls in the Controls panel.
//
// The builtin list below mirrors pi's `BUILTIN_SLASH_COMMANDS` (kept in sync
// by hand — it is not importable from the package's public exports). It is
// display metadata only: name + description + argument hint.

export interface SlashPaletteEntry {
  name: string;
  description?: string;
  argumentHint?: string;
  source: "extension" | "prompt" | "skill" | "builtin";
  /** "control" = drivable from the web via a prompt; "terminal" = display only. */
  drivable: "control" | "terminal";
}

/** Display-only builtin TUI commands (not drivable from the web in v1). */
export const BUILTIN_SLASH: ReadonlyArray<{
  name: string;
  description: string;
  argumentHint?: string;
}> = [
  { name: "settings", description: "Open settings menu" },
  {
    name: "model",
    description: "Select model (opens selector UI)",
    argumentHint: "<provider/model>",
  },
  {
    name: "thinking",
    description: "Set thinking level",
    argumentHint: "<level>",
  },
  {
    name: "scoped-models",
    description: "Enable/disable models for Ctrl+P cycling",
  },
  {
    name: "export",
    description: "Export session (HTML default, or specify path: .html/.jsonl)",
  },
  {
    name: "import",
    description: "Import and resume a session from a JSONL file",
  },
  { name: "share", description: "Share session as a secret GitHub gist" },
  { name: "copy", description: "Copy last agent message to clipboard" },
  { name: "name", description: "Set session display name" },
  { name: "session", description: "Show session info and stats" },
  { name: "changelog", description: "Show changelog entries" },
  { name: "hotkeys", description: "Show all keyboard shortcuts" },
  {
    name: "fork",
    description: "Create a new fork from a previous user message",
  },
  {
    name: "clone",
    description: "Duplicate the current session at the current position",
  },
  { name: "tree", description: "Navigate session tree (switch branches)" },
  {
    name: "trust",
    description: "Save project trust decision for future sessions",
  },
  {
    name: "login",
    description: "Configure provider authentication",
    argumentHint: "<provider>",
  },
  { name: "logout", description: "Remove provider authentication" },
  { name: "new", description: "Start a new session" },
  { name: "compact", description: "Manually compact the session context" },
  { name: "resume", description: "Resume a different session" },
  {
    name: "reload",
    description:
      "Reload keybindings, extensions, skills, prompts, themes, and context files",
  },
  { name: "quit", description: "Quit" },
];

/** Map a runtime `getCommands()` entry to a palette entry (drivable="control"). */
export function toPaletteEntry(cmd: {
  name: string;
  description?: string;
  argumentHint?: string;
  source?: string;
}): SlashPaletteEntry {
  const src = cmd.source;
  const source: SlashPaletteEntry["source"] =
    src === "prompt" ? "prompt" : src === "skill" ? "skill" : "extension";
  return {
    name: cmd.name,
    description: cmd.description,
    argumentHint: cmd.argumentHint,
    source,
    drivable: "control",
  };
}

/**
 * Merge a runtime command list with the display-only builtin list. Builtins
 * are tagged "terminal". Runtime (extension/prompt/skill) commands are tagged
 * "control". If a builtin shares a name with a runtime command, the runtime
 * one wins (it is drivable).
 */
export function buildPalette(
  runtimeCommands: Array<{
    name: string;
    description?: string;
    argumentHint?: string;
    source?: string;
  }>,
): SlashPaletteEntry[] {
  const out = new Map<string, SlashPaletteEntry>();
  for (const c of BUILTIN_SLASH) {
    out.set(c.name, {
      name: c.name,
      description: c.description,
      argumentHint: c.argumentHint,
      source: "builtin",
      drivable: "terminal",
    });
  }
  for (const c of runtimeCommands) {
    const e = toPaletteEntry(c);
    // A runtime command overrides a same-named builtin (it's drivable).
    out.set(c.name, e);
  }
  return [...out.values()];
}
