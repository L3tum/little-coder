import { ManagedBashSession } from "./bash-mode/bash-session.ts";
import {
  appendProjectHistory,
  matchHistoryEntries,
  readGlobalShellHistory,
  readProjectHistory,
} from "./bash-mode/history.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Bash session controller
// ═══════════════════════════════════════════════════════════════════════════

export function getShellPath(): string {
  return process.env.SHELL || "/bin/sh";
}

export function getShellCwd(state: PowerlineState): string {
  return state.bashSession?.state.cwd ?? state.currentCtx?.cwd ?? process.cwd();
}

export interface BashController {
  getShellHistoryEntries(prefix: string): string[];
  ensureBashSession(): Promise<ManagedBashSession>;
  runShellCommand(command: string, ctx: PowerlineCtx): Promise<void>;
  setBashModeActive(value: boolean, ctx: PowerlineCtx): Promise<void>;
}

export interface BashControllerDeps {
  requestStatusRender(delayMs?: number): void;
}

export function createBashController(
  state: PowerlineState,
  deps: BashControllerDeps,
): BashController {
  function getShellHistoryEntries(prefix: string): string[] {
    const project = matchHistoryEntries(
      readProjectHistory(state.currentCtx?.cwd ?? process.cwd()).map(
        (entry) => entry.command,
      ),
      prefix,
      50,
    );
    const global = matchHistoryEntries(
      readGlobalShellHistory(getShellPath()),
      prefix,
      50,
    );
    return [...new Set([...project, ...global])];
  }

  async function ensureBashSession(): Promise<ManagedBashSession> {
    if (!state.bashSession) {
      state.bashSession = new ManagedBashSession(
        getShellPath(),
        state.currentCtx?.cwd ?? process.cwd(),
        state.bashTranscript,
        deps.requestStatusRender,
        (command, cwd) =>
          appendProjectHistory(
            state.currentCtx?.cwd ?? process.cwd(),
            command,
            cwd,
          ),
      );
    }
    await state.bashSession.ensureReady();
    return state.bashSession;
  }

  async function runShellCommand(
    command: string,
    ctx: PowerlineCtx,
  ): Promise<void> {
    try {
      const session = await ensureBashSession();
      await session.runCommand(command);
      deps.requestStatusRender();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Failed to run shell command: ${message}`, "error");
    }
  }

  async function setBashModeActive(
    value: boolean,
    ctx: PowerlineCtx,
  ): Promise<void> {
    if (value === state.bashModeActive) return;
    if (!value && state.bashSession?.state.running) {
      ctx.ui.notify(
        "Wait for the current shell command to finish before leaving bash mode",
        "warning",
      );
      return;
    }

    if (value) {
      try {
        const session = await ensureBashSession();
        state.bashModeActive = true;
        state.currentEditor?.dismissBashModeUi?.();
        state.currentEditor?.refreshGhostSuggestion?.();
        deps.requestStatusRender();
        ctx.ui.notify(`Bash mode enabled (${session.state.shellName})`, "info");
      } catch (error) {
        state.bashSession?.dispose();
        state.bashSession = null;
        state.bashModeActive = false;
        deps.requestStatusRender();
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Failed to start shell session: ${message}`, "error");
      }
      return;
    }

    state.bashModeActive = value;
    state.currentEditor?.dismissBashModeUi?.();
    deps.requestStatusRender();
    ctx.ui.notify("Bash mode disabled", "info");
  }

  return {
    getShellHistoryEntries,
    ensureBashSession,
    runShellCommand,
    setBashModeActive,
  };
}
