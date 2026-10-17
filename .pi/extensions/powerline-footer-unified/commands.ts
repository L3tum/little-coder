import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { PRESETS } from "./presets.ts";
import {
  normalizePreset,
  writePowerlineOptionSetting,
  writePowerlinePresetSetting,
} from "./gather.ts";
import { getPromptHistoryState } from "./prompt-history.ts";
import { CHAT_JUMP_SHORTCUTS } from "./shortcuts-config.ts";
import {
  generateVibesBatch,
  getVibeFileCount,
  getVibeMode,
  getVibeModel,
  getVibeTheme,
  hasVibeFile,
  setVibeMode,
  setVibeModel,
  setVibeTheme,
} from "./working-vibes.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";
import type { BashController } from "./bash-controller.ts";
import type { EditorSetup } from "./editor-setup.ts";
import type { FixedEditorController } from "./fixed-editor-controller.ts";
import type { StashController } from "./stash.ts";
import type { RenderScheduler } from "./render-scheduler.ts";
import type { WelcomeDismissScheduler } from "./welcome-dismiss.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Command + shortcut registration (/powerline, /stash-history, /bash-mode,
// /bash-reset, /vibe, pi.registerShortcut)
// ═══════════════════════════════════════════════════════════════════════════

export interface CommandHandlers {
  register(pi: ExtensionAPI): void;
}

export interface CommandHandlersDeps {
  state: PowerlineState;
  editorSetup: EditorSetup;
  bash: BashController;
  stash: StashController;
  fixedEditor: FixedEditorController;
  fixedEditorTeardown(options?: { resetExtendedKeyboardModes?: boolean }): void;
  statusRenderScheduler: RenderScheduler;
  welcomeDismissScheduler: WelcomeDismissScheduler<PowerlineCtx>;
  requestStatusRender(delayMs?: number): void;
  resetLayoutCache(): void;
}

export function createCommandHandlers(
  deps: CommandHandlersDeps,
): CommandHandlers {
  const state = deps.state;

  function register(pi: ExtensionAPI) {
    pi.registerCommand("powerline", {
      description: "Configure powerline status (toggle, preset)",
      handler: async (args, ctx) => {
        // Update context reference (command ctx may have more methods)
        state.currentCtx = ctx;

        if (!args?.trim()) {
          // Toggle
          state.enabled = !state.enabled;
          if (state.enabled) {
            deps.editorSetup.setup(ctx);
            ctx.ui.notify("Powerline enabled", "info");
          } else {
            state.bashSession?.dispose();
            state.bashSession = null;
            state.bashTranscript.clear();
            state.bashModeActive = false;
            state.dismissWelcomeOverlay?.();
            state.dismissWelcomeOverlay = null;
            state.welcomeHeaderActive = false;
            state.welcomeOverlayShouldDismiss = false;
            deps.welcomeDismissScheduler.cancel();
            getPromptHistoryState().savedPromptHistory = [];
            state.stashedEditorText = null;
            ctx.ui.setStatus("stash", undefined);
            state.restoreFooterStatusRepaintHook?.();
            state.restoreFooterStatusRepaintHook = null;
            deps.fixedEditorTeardown();
            state.stashShortcutInputUnsubscribe?.();
            state.stashShortcutInputUnsubscribe = null;
            // Clear all custom UI components
            ctx.ui.setEditorComponent(undefined);
            ctx.ui.setFooter(undefined);
            ctx.ui.setHeader(undefined);
            ctx.ui.setWidget("powerline-top", undefined);
            ctx.ui.setWidget("powerline-secondary", undefined);
            ctx.ui.setWidget("powerline-bash-transcript", undefined);
            ctx.ui.setWidget("powerline-status", undefined);
            ctx.ui.setWidget("powerline-last-prompt", undefined);
            state.footerDataRef = null;
            state.tuiRef = null;
            state.currentEditor = null;
            deps.statusRenderScheduler.cancel();
            deps.resetLayoutCache();
            ctx.ui.notify("Powerline disabled", "info");
          }
          return;
        }

        const normalizedArgs = args.trim().toLowerCase();
        const mouseScrollMatch = /^mouse-scroll(?:\s+(on|off|toggle))?$/.exec(
          normalizedArgs,
        );
        if (mouseScrollMatch) {
          const mode = mouseScrollMatch[1] ?? "toggle";
          state.config.mouseScroll =
            mode === "toggle" ? !state.config.mouseScroll : mode === "on";
          if (
            state.enabled &&
            ctx.hasUI &&
            state.config.fixedEditor &&
            state.tuiRef &&
            state.currentEditor
          ) {
            deps.fixedEditor.install(ctx, state.tuiRef);
          }

          if (
            await writePowerlineOptionSetting(
              ctx.cwd,
              { mouseScroll: state.config.mouseScroll },
              state.config.preset,
            )
          ) {
            ctx.ui.notify(
              `Powerline mouse scroll ${state.config.mouseScroll ? "enabled" : "disabled"}`,
              "info",
            );
          } else {
            ctx.ui.notify(
              `Powerline mouse scroll ${state.config.mouseScroll ? "enabled" : "disabled"} (not persisted; check settings.json)`,
              "warning",
            );
          }
          return;
        }

        const fixedEditorMatch = /^fixed-editor(?:\s+(on|off|toggle))?$/.exec(
          normalizedArgs,
        );
        if (fixedEditorMatch) {
          const mode = fixedEditorMatch[1] ?? "toggle";
          state.config.fixedEditor =
            mode === "toggle" ? !state.config.fixedEditor : mode === "on";
          if (state.enabled && ctx.hasUI) {
            deps.editorSetup.setup(ctx);
          }

          if (
            await writePowerlineOptionSetting(
              ctx.cwd,
              { fixedEditor: state.config.fixedEditor },
              state.config.preset,
            )
          ) {
            ctx.ui.notify(
              `Powerline fixed editor ${state.config.fixedEditor ? "enabled" : "disabled"}`,
              "info",
            );
          } else {
            ctx.ui.notify(
              `Powerline fixed editor ${state.config.fixedEditor ? "enabled" : "disabled"} (not persisted; check settings.json)`,
              "warning",
            );
          }
          return;
        }

        const preset = normalizePreset(args);
        if (preset) {
          state.config.preset = preset;
          deps.resetLayoutCache();
          if (state.enabled) {
            deps.editorSetup.setup(ctx);
          }

          if (await writePowerlinePresetSetting(preset, ctx.cwd)) {
            ctx.ui.notify(`Preset set to: ${preset}`, "info");
          } else {
            ctx.ui.notify(
              `Preset set to: ${preset} (not persisted; check settings.json)`,
              "warning",
            );
          }
          return;
        }

        // Show available presets
        const presetList = Object.keys(PRESETS).join(", ");
        ctx.ui.notify(`Available presets: ${presetList}`, "info");
      },
    });

    pi.registerCommand("stash-history", {
      description: "Open prompt history picker",
      handler: async (_args, ctx) => {
        if (!ctx.hasUI) return;
        if (!state.enabled) {
          ctx.ui.notify("Powerline is disabled", "info");
          return;
        }

        await deps.stash.openStashHistory(ctx);
      },
    });

    pi.registerCommand("bash-mode", {
      description: "Toggle sticky bash mode (on, off, toggle)",
      handler: async (args, ctx) => {
        const mode = args?.trim().toLowerCase() || "toggle";
        if (mode === "on") {
          await deps.bash.setBashModeActive(true, ctx);
          return;
        }
        if (mode === "off") {
          await deps.bash.setBashModeActive(false, ctx);
          return;
        }
        if (mode === "toggle") {
          await deps.bash.setBashModeActive(!state.bashModeActive, ctx);
          return;
        }
        ctx.ui.notify("Usage: /bash-mode [on|off|toggle]", "warning");
      },
    });

    pi.registerCommand("bash-reset", {
      description: "Reset the managed bash session",
      handler: async (_args, ctx) => {
        state.bashSession?.dispose();
        state.bashSession = null;
        state.bashTranscript.clear();
        if (state.bashModeActive) {
          try {
            await deps.bash.ensureBashSession();
          } catch (error) {
            state.bashModeActive = false;
            const message =
              error instanceof Error ? error.message : String(error);
            ctx.ui.notify(
              `Failed to restart shell session: ${message}`,
              "error",
            );
            deps.requestStatusRender();
            return;
          }
        }
        deps.requestStatusRender();
        ctx.ui.notify("Bash session reset", "info");
      },
    });

    pi.registerShortcut(state.bashModeSettings.toggleShortcut as KeyId, {
      description: "Toggle bash mode",
      handler: async (ctx) => {
        if (!state.enabled || !ctx.hasUI) return;
        await deps.bash.setBashModeActive(!state.bashModeActive, ctx);
      },
    });

    pi.registerShortcut("alt+s", {
      description: "Stash/restore editor text",
      handler: async (ctx) => {
        if (!state.enabled || !ctx.hasUI) return;
        deps.stash.stashOrRestoreEditorText(ctx);
      },
    });

    pi.registerShortcut(state.resolvedShortcuts.stashHistory as KeyId, {
      description: "Open prompt history picker",
      handler: async (ctx) => {
        if (!state.enabled || !ctx.hasUI) return;
        await deps.stash.openStashHistory(ctx);
      },
    });

    pi.registerShortcut(state.resolvedShortcuts.copyEditor as KeyId, {
      description: "Copy full editor text",
      handler: async (ctx) => {
        if (!state.enabled || !ctx.hasUI) return;

        const text = deps.stash.getEditorTextForClipboard(ctx);
        if (!text) return;

        await deps.stash.copyTextToClipboard(ctx, text, "Copied editor text");
      },
    });

    pi.registerShortcut(state.resolvedShortcuts.cutEditor as KeyId, {
      description: "Cut full editor text",
      handler: async (ctx) => {
        if (!state.enabled || !ctx.hasUI) return;

        const text = deps.stash.getEditorTextForClipboard(ctx);
        if (!text) return;

        const ok = await deps.stash.copyTextToClipboard(ctx, text);
        if (ok) {
          ctx.ui.setEditorText("");
          ctx.ui.notify("Cut editor text", "info");
        } else {
          ctx.ui.notify(
            "Cut failed: clipboard copy did not land — editor text kept",
            "warning",
          );
        }
      },
    });

    for (const { shortcutKey, description, action } of CHAT_JUMP_SHORTCUTS) {
      pi.registerShortcut(state.resolvedShortcuts[shortcutKey] as KeyId, {
        description,
        handler: async (ctx) => {
          if (!state.enabled || !ctx.hasUI) return;
          deps.stash.runPowerlineShortcut(ctx, { kind: "chat", action });
        },
      });
    }

    pi.registerCommand("vibe", {
      description:
        "Set working message theme. Usage: /vibe [theme|off|mode|model|generate]",
      handler: async (args, ctx) => {
        const parts = args?.trim().split(/\s+/) || [];
        const subcommand = parts[0]?.toLowerCase();

        // No args: show current status
        if (!args || !args.trim()) {
          const theme = getVibeTheme();
          const mode = getVibeMode();
          const model = getVibeModel();
          let status = `Vibe: ${theme || "off"} | Mode: ${mode} | Model: ${model}`;
          if (theme && mode === "file") {
            const count = getVibeFileCount(theme);
            status +=
              count > 0 ? ` | File: ${count} vibes` : " | File: not found";
          }
          ctx.ui.notify(status, "info");
          return;
        }

        // /vibe model [spec] - show or set model
        if (subcommand === "model") {
          const modelSpec = parts.slice(1).join(" ");
          if (!modelSpec) {
            ctx.ui.notify(`Current vibe model: ${getVibeModel()}`, "info");
            return;
          }
          // Validate format (provider/modelId)
          if (!modelSpec.includes("/")) {
            ctx.ui.notify(
              "Invalid model format. Use: provider/modelId (e.g., openai-codex/gpt-5.4-mini)",
              "error",
            );
            return;
          }
          const persisted = await setVibeModel(modelSpec);
          if (persisted) {
            ctx.ui.notify(`Vibe model set to: ${modelSpec}`, "info");
          } else {
            ctx.ui.notify(
              `Vibe model set to: ${modelSpec} (not persisted; check settings.json)`,
              "warning",
            );
          }
          return;
        }

        // /vibe mode [generate|file] - show or set mode
        if (subcommand === "mode") {
          const newMode = parts[1]?.toLowerCase();
          if (!newMode) {
            ctx.ui.notify(`Current vibe mode: ${getVibeMode()}`, "info");
            return;
          }
          if (newMode !== "generate" && newMode !== "file") {
            ctx.ui.notify("Invalid mode. Use: generate or file", "error");
            return;
          }
          // Check if file exists when switching to file mode
          const theme = getVibeTheme();
          if (newMode === "file" && theme && !hasVibeFile(theme)) {
            ctx.ui.notify(
              `No vibe file for "${theme}". Run /vibe generate ${theme} first`,
              "error",
            );
            return;
          }
          const persisted = await setVibeMode(newMode);
          if (persisted) {
            ctx.ui.notify(`Vibe mode set to: ${newMode}`, "info");
          } else {
            ctx.ui.notify(
              `Vibe mode set to: ${newMode} (not persisted; check settings.json)`,
              "warning",
            );
          }
          return;
        }

        // /vibe generate <theme> [count] - generate vibes and save to file
        if (subcommand === "generate") {
          const theme = parts[1];
          const parsedCount = Number.parseInt(parts[2] ?? "", 10);
          const count = Number.isFinite(parsedCount)
            ? Math.min(Math.max(Math.floor(parsedCount), 1), 500)
            : 100;

          if (!theme) {
            ctx.ui.notify("Usage: /vibe generate <theme> [count]", "error");
            return;
          }

          ctx.ui.notify(`Generating ${count} vibes for "${theme}"...`, "info");

          const result = await generateVibesBatch(theme, count);

          if (result.success) {
            ctx.ui.notify(
              `Generated ${result.count} vibes for "${theme}" → ${result.filePath}`,
              "info",
            );
          } else {
            ctx.ui.notify(`Failed to generate vibes: ${result.error}`, "error");
          }
          return;
        }

        // /vibe off - disable
        if (subcommand === "off") {
          const persisted = await setVibeTheme(null);
          if (persisted) {
            ctx.ui.notify("Vibe disabled", "info");
          } else {
            ctx.ui.notify(
              "Vibe disabled (not persisted; check settings.json)",
              "warning",
            );
          }
          return;
        }

        // /vibe <theme> - set theme (preserve original casing)
        const theme = args.trim();
        const persisted = await setVibeTheme(theme);
        const mode = getVibeMode();
        if (mode === "file" && !hasVibeFile(theme)) {
          const suffix = persisted
            ? ""
            : " (not persisted; check settings.json)";
          ctx.ui.notify(
            `Vibe set to: ${theme} (file mode, but no file found - run /vibe generate ${theme})${suffix}`,
            "warning",
          );
        } else if (persisted) {
          ctx.ui.notify(`Vibe set to: ${theme}`, "info");
        } else {
          ctx.ui.notify(
            `Vibe set to: ${theme} (not persisted; check settings.json)`,
            "warning",
          );
        }
      },
    });
  }

  return { register };
}
