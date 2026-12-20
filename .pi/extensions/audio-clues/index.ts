// Audio clues for little-coder: two short sounds that let you tell, from
// across the room, that the agent needs your input or that a run has
// finished.
//
// Cues (opt-out; on by default, TUI mode only):
//   - "attention" — played on `tool_execution_start` when the tool being
//     started is a "user-wait" tool, i.e. one that blocks until a HUMAN
//     responds (an interactive question or a plan review). The tool list is
//     read from the GLOBAL setting `little_coder.concurrency_user_wait_tools`
//     via readUserWaitTools — the SAME single source of truth the
//     concurrency extension uses to release the session's slot while the run
//     waits. Two consequences, both deliberate:
//       * the tool list is GLOBAL-SCOPE only — a project's
//         .pi/settings.json can never extend it (even when trusted);
//       * setting the list to `[]` (which also disables the concurrency
//         slot release) silences the attention cue by design.
//   - "done" — played on `agent_settled`, which fires exactly ONCE per
//     request on every exit path (success, error, abort) — after any
//     automatic retry, compaction, or queued continuation. `agent_end` is
//     deliberately NOT used: it fires per loop iteration, so a run that
//     auto-continues or compacts would chime several times.
//
// TUI-only scope: both handlers return early unless ctx.mode === "tui",
// and the /clue test preview refuses to play outside the TUI (a headless
// child receiving /clue test must not spawn host-side audio — Web-UI
// audio cues are a follow-up, see runbook). The gate is on `mode`, NOT `hasUI` — hasUI is true in BOTH TUI and RPC
// modes, and the web UI spawns headless `--mode rpc` children that would
// otherwise chime on every web session (the opposite of the intent; cf.
// the mode gate in .pi/extensions/webui/index.ts). print/json processes —
// including subagent children, which run `--mode json` — play nothing: no
// sound, no BEL, no stdout writes.
//
// Subagent guard: when LITTLE_CODER_SUBAGENT / PI_SUBAGENT_DEPTH is set
// (the same isSubagentProcess check as the concurrency extension) both
// handlers return early. This is defense in depth — subagent children run
// `--mode json`, so the mode gate above already silences them; the env
// guard keeps them silent even if a subagent ever gained a UI mode.
//
// Playback: fire-and-forget — spawn(cmd, args, { detached: true,
// stdio: "ignore" }) + child.unref() + swallowed `error` event. Never
// awaited and never execSync: pi AWAITS event handlers (see the
// concurrency extension header), so an awaited player would stall the run.
// Per-cue command resolution order (resolveCueCommand):
//   (1) settings override: `little_coder.audio_clues.<cue>_command`
//       (trust-gated project → global → pkg precedence, like the other
//       little_coder keys);
//   (2) the per-OS default table below — with one Linux refinement: the
//       freedesktop .oga files come from the OPTIONAL sound-theme-
//       freedesktop package (present on most full desktop distros, ABSENT
//       on minimal boxes: WSL2, Debian slim, CI containers), so on linux
//       the default resolves at runtime to `paplay` + the freedesktop file
//       when it exists, else a tone WAV synthesized once per process into
//       a mkdtemp dir under os.tmpdir (linuxSoundFile) — keeping the
//       default audible on minimal boxes instead of failing silently;
//   (3) null → no audio.
// The terminal bell (BEL, \x07) and the audio player are coordinated by the
// `bell` setting ("both" | "only" | "off", default "only"):
//   "both" — the player plays AND BEL is written alongside it;
//   "only" — BEL REPLACES the player (default): the host terminal's visual
//            indicator (e.g. Windows Terminal's tab bell icon) is driven by
//            BEL, not by audio, so this gives the cue without our own tone;
//   "off"  — audio only, no BEL.
// BEL is written only when ctx.mode === "tui" AND process.stdout.isTTY;
// with "only", a TUI whose stdout is not a TTY falls back to the player.
// (Headless modes never play anything, as ever.)
// Command strings are tokenized on whitespace (split /\s+/) — NO shell is
// involved (the win32 default spawns powershell directly), so a quoted
// argument containing spaces is not representable in a *_command override.
//
// Settings: one key, `little_coder.audio_clues`, an object:
//   { enabled?: boolean (default true),
//     attention_command?: string,
//     done_command?: string,
//     bell?: "both" | "only" | "off" (default "only") }
// read on EVERY event (unmemoized, like the other concurrency readers) via
// the established trust-gated pattern (bash-cwd's resolveBashMaxBytes):
//   resolveLittleCoderSettings(cwd)
//     → isProjectTrustedFailClosed(cwd, r.defaultProjectTrust)
//     → resolveKey(r, "audio_clues", trusted)
// A malformed value (anything but a plain object) → all defaults. The
// defaults live in this file (no .pi/settings.json change); the pkg scope
// is the lowest-precedence fallback. Unlike the user-wait tool list above,
// `audio_clues` CAN be set per-project — a trusted repo may tune its own
// sounds.
//
// Fail-safe: the entire cue path of each handler is wrapped in try/catch —
// a missing player, a bad sound file, or a spawn failure (ENOENT) is a
// silent no-op. Audio must never break or delay a run.
//
// Command: `/clue [on|off|test]` — status / enable / disable / preview:
//   - `/clue`      → status: the effective `enabled` flag plus the resolved
//     command of each cue (or the BEL-fallback note). Read-only.
//   - `/clue on`   → writes `little_coder.audio_clues.enabled: true` to the
//     GLOBAL settings (`updateGlobalSettings`: the shared locked+atomic
//     writer, so concurrent little-coder processes cannot clobber each
//     other). A TRUSTED project-scope `audio_clues` still wins over the
//     global write (see the settings section above) — the handler re-reads
//     the effective state after the write and warns when it differs.
//   - `/clue off`  → same, with `enabled: false`.
//   - `/clue test` → plays the attention cue, then the done cue, using the
//     CURRENT settings (the `*_command` overrides apply) but IGNORING
//     `enabled` — the point of the preview is to hear the cues even right
//     after turning them off. It never writes settings.

// The cue engine (settings read/write, command resolution, synth fallback,
// playCue) lives in _shared/audio-cues.ts — shared verbatim with the
// permission-gate and security prompts. Re-exported here so existing
// importers/tests keep resolving through this extension module.
import {
  describeAudioClues,
  playCue,
  readAudioCluesSettings,
  setAudioCluesEnabledGlobal,
} from "../_shared/audio-cues.ts";
export {
  type AudioCluesBell,
  type AudioCluesCue,
  type AudioCluesSettings,
  DEFAULT_CUE_COMMANDS,
  LINUX_SOUND_FILES,
  cueDisplay,
  describeAudioClues,
  linuxDefaultCommand,
  linuxSoundFile,
  playCue,
  readAudioCluesSettings,
  resolveCueCommand,
  setAudioCluesEnabledGlobal,
  type SynthNote,
} from "../_shared/audio-cues.ts";
import { readUserWaitTools } from "../_shared/concurrency.mjs";
import { isSubagentProcess } from "../_shared/subagent-process.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("tool_execution_start", (event, ctx) => {
    try {
      // A delegated run must not sound twice (parent + child) — same guard
      // as the concurrency extension.
      if (isSubagentProcess()) return;
      // TUI only: headless rpc/print/json processes stay silent (no BEL).
      if (ctx.mode !== "tui") return;
      const toolName = typeof event.toolName === "string" ? event.toolName : "";
      // The GLOBAL user-wait tool list is the single source of truth (see
      // header); re-read on every call, unmemoized.
      if (!readUserWaitTools().includes(toolName)) return;
      const settings = readAudioCluesSettings(ctx.cwd);
      if (!settings.enabled) return;
      playCue("attention", settings, ctx);
    } catch {
      // audio must never break or delay a run (see header)
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    try {
      if (isSubagentProcess()) return;
      if (ctx.mode !== "tui") return;
      const settings = readAudioCluesSettings(ctx.cwd);
      if (!settings.enabled) return;
      playCue("done", settings, ctx);
    } catch {
      // same as above
    }
  });

  pi.registerCommand("clue", {
    description:
      "Audio clues: /clue [on|off|test] — status, enable/disable, or preview the cues",
    handler: async (args, ctx) => {
      const notify = (
        message: string,
        type: "info" | "warning" | "error" = "info",
      ) => {
        ctx.ui?.notify?.(message, type);
      };
      const sub = String(args ?? "")
        .trim()
        .toLowerCase();
      try {
        if (sub === "") {
          notify(describeAudioClues(ctx.cwd));
          return;
        }
        if (sub === "on" || sub === "off") {
          const enable = sub === "on";
          const res = await setAudioCluesEnabledGlobal(enable);
          if (!res.ok) {
            notify(
              `audio clues: failed to ${enable ? "enable" : "disable"}: ${res.error ?? "unknown error"}`,
              "error",
            );
            return;
          }
          // Re-read: a TRUSTED project-scope audio_clues still beats the
          // global write — warn when the effective state differs.
          const effective = readAudioCluesSettings(ctx.cwd);
          if (effective.enabled === enable) {
            notify(
              `audio clues: ${enable ? "on" : "off"} (global ${res.path})`,
            );
          } else {
            notify(
              `audio clues: wrote ${enable ? "on" : "off"} to global ${res.path}, but the effective state is ${effective.enabled ? "on" : "off"} (a project-scope little_coder.audio_clues overrides the global one)`,
              "warning",
            );
          }
          return;
        }
        if (sub === "test") {
          // Preview: honors the *_command overrides but IGNORES `enabled`
          // (see header) — you should hear the cues even right after
          // `/clue off`.
          //
          // TUI-only gate (same rationale as the event handlers): the
          // web UI spawns headless `--mode rpc` children, and an explicit
          // `/clue test` there would still spawn the player on the host.
          // Headless children should not emit host-side audio; Web-UI audio
          // cues are a follow-up (see runbook).
          if (ctx.mode !== "tui") {
            notify(
              `audio clues: /clue test only plays in TUI sessions (current mode: ${ctx.mode}) — no audio was played here`,
              "warning",
            );
            return;
          }
          const settings = readAudioCluesSettings(ctx.cwd);
          playCue("attention", settings, ctx);
          playCue("done", settings, ctx);
          notify(
            `played the attention, then the done cue (${settings.enabled ? "clues are on" : "clues are currently off — this preview ignores enabled"})`,
          );
          return;
        }
        notify(
          `unknown argument "${sub}" — usage: /clue [on|off|test]`,
          "warning",
        );
      } catch (err) {
        // A command must not take the TUI down with it.
        notify(
          `audio clues: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });
}
