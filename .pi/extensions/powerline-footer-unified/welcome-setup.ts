import type { Theme } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import {
  WelcomeComponent,
  WelcomeHeader,
  discoverLoadedCountsCached,
  getRecentSessionsCached,
} from "./welcome.ts";
import { isRecord } from "./gather.ts";
import type { WelcomeDismissScheduler } from "./welcome-dismiss.ts";
import type { PowerlineCtx, PowerlineState } from "./state.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Welcome header / overlay setup + dismissal
// ═══════════════════════════════════════════════════════════════════════════

export interface WelcomeSetup {
  dismiss(ctx: PowerlineCtx): void;
  scheduleDismiss(ctx: PowerlineCtx): void;
  setupHeader(ctx: PowerlineCtx): void;
  setupOverlay(ctx: PowerlineCtx): void;
}

export function createWelcomeSetup(
  state: PowerlineState,
  dismissScheduler: WelcomeDismissScheduler<PowerlineCtx>,
): WelcomeSetup {
  function dismiss(ctx: PowerlineCtx) {
    dismissScheduler.cancel();

    if (state.dismissWelcomeOverlay) {
      state.dismissWelcomeOverlay();
      state.dismissWelcomeOverlay = null;
    } else {
      // The startup overlay mounts after a delay; dismiss it immediately if it appears later.
      state.welcomeOverlayShouldDismiss = true;
    }
    if (state.welcomeHeaderActive) {
      state.welcomeHeaderActive = false;
      ctx.ui.setHeader(undefined);
    }
  }

  function scheduleDismiss(ctx: PowerlineCtx) {
    if (
      !state.dismissWelcomeOverlay &&
      state.welcomeOverlayShouldDismiss &&
      !state.welcomeHeaderActive
    )
      return;
    dismissScheduler.schedule(ctx);
  }

  function setupHeader(ctx: PowerlineCtx) {
    const modelName = ctx.model?.name || ctx.model?.id || "No model";
    const providerName = ctx.model?.provider || "Unknown";
    // TTL-cached sweeps (welcome.ts): shared with the branding header and
    // the overlay, so the startup header costs at most one sweep per window.
    const loadedCounts = discoverLoadedCountsCached();
    const recentSessions = getRecentSessionsCached(3);

    const header = new WelcomeHeader(
      modelName,
      providerName,
      recentSessions,
      loadedCounts,
    );
    state.welcomeHeaderActive = true;

    ctx.ui.setHeader(() => {
      return {
        render(width: number): string[] {
          return header.render(width);
        },
        invalidate() {
          header.invalidate();
        },
      };
    });
  }

  function setupOverlay(ctx: PowerlineCtx) {
    const modelName = ctx.model?.name || ctx.model?.id || "No model";
    const providerName = ctx.model?.provider || "Unknown";

    const overlaySessionGeneration = state.sessionGeneration;

    // Small delay to let pi-mono finish initialization
    setTimeout(() => {
      if (
        !state.enabled ||
        state.welcomeOverlayShouldDismiss ||
        state.isStreaming ||
        overlaySessionGeneration !== state.sessionGeneration
      ) {
        state.welcomeOverlayShouldDismiss = false;
        return;
      }

      // Sweeps DEFERRED past the early-return guards: a suppressed overlay
      // pays zero filesystem-sweep cost (TTL-cached for the shown case).
      const loadedCounts = discoverLoadedCountsCached();
      const recentSessions = getRecentSessionsCached(3);
      const sessionEvents = ctx.sessionManager?.getBranch?.() ?? [];
      const hasActivity = sessionEvents.some((entry: unknown) => {
        if (!isRecord(entry)) return false;
        if (entry.type === "tool_call" || entry.type === "tool_result")
          return true;
        return (
          entry.type === "message" &&
          isRecord(entry.message) &&
          entry.message.role === "assistant"
        );
      });
      if (hasActivity) {
        return;
      }

      ctx.ui
        .custom(
          (
            tui: TUI,
            _theme: Theme,
            _keybindings: KeybindingsManager,
            done: (result: void) => void,
          ) => {
            const welcome = new WelcomeComponent(
              modelName,
              providerName,
              recentSessions,
              loadedCounts,
            );

            let countdown = 30;
            let dismissed = false;
            let interval: ReturnType<typeof setInterval> | null = null;

            const dismissOverlay = () => {
              if (dismissed) return;
              dismissed = true;
              if (interval) clearInterval(interval);
              state.dismissWelcomeOverlay = null;
              done();
            };

            interval = setInterval(() => {
              if (dismissed) return;
              countdown--;
              welcome.setCountdown(countdown);
              tui.requestRender();
              if (countdown <= 0) dismissOverlay();
            }, 1000);

            state.dismissWelcomeOverlay = dismissOverlay;

            if (state.welcomeOverlayShouldDismiss) {
              state.welcomeOverlayShouldDismiss = false;
              dismissOverlay();
            }

            return {
              focused: false,
              invalidate: () => welcome.invalidate(),
              render: (width: number) => welcome.render(width),
              handleInput: () => dismissOverlay(),
              dispose: () => {
                dismissed = true;
                if (interval) clearInterval(interval);
              },
            };
          },
          {
            overlay: true,
            // Default anchor is "center" — the old verticalAlign/horizontalAlign
            // overlayOptions are no longer part of pi-tui's OverlayOptions.
          },
        )
        .catch((error: unknown) => {
          console.debug("[powerline-footer] Welcome overlay failed:", error);
        });
    }, 100);
  }

  return { dismiss, scheduleDismiss, setupHeader, setupOverlay };
}
