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

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readUserWaitTools } from "../_shared/concurrency.mjs";
import {
  resolveKey,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";

export type AudioCluesCue = "attention" | "done";

/**
 * How the terminal bell (BEL) relates to the audio player:
 * - "both": the player plays AND BEL is written alongside it;
 * - "only": BEL replaces the player (visual indicator, no tone of our own) —
 *   the default;
 * - "off":  audio only, no BEL.
 */
export type AudioCluesBell = "both" | "only" | "off";

export interface AudioCluesSettings {
  enabled: boolean;
  attentionCommand: string | undefined;
  doneCommand: string | undefined;
  bell: AudioCluesBell;
}

const DEFAULT_AUDIO_CLUES: AudioCluesSettings = {
  enabled: true,
  attentionCommand: undefined,
  doneCommand: undefined,
  bell: "only",
};

/**
 * The freedesktop alert sounds the Linux default plays. They come from
 * the OPTIONAL `sound-theme-freedesktop` package — present on most full
 * desktop distros, absent on minimal boxes (WSL2, Debian slim, CI
 * containers). `linuxSoundFile()` checks for them at resolve time and
 * falls back to a synthesized tone when they're missing (below).
 */
export const LINUX_SOUND_FILES: Record<AudioCluesCue, string> = {
  attention: "/usr/share/sounds/freedesktop/stereo/alarm.oga",
  done: "/usr/share/sounds/freedesktop/stereo/ding.oga",
};

/**
 * The notes synthesized when the freedesktop files are missing (see
 * linuxSoundFile). Attention is a single 880 Hz beep — the same pitch as
 * the Windows default. Done is a DESCENDING two-note chime (880 → 587 Hz
 * with a 90 ms gap, ~550 ms total): a single 150 ms tone proved too short
 * to register across a room, and the ding-dong descent is unmistakably
 * "finished" (and clearly distinct from the single attention beep).
 */
export interface SynthNote {
  freq: number;
  ms: number;
  /** Silence (ms) after this note, before the next one. */
  gapMs?: number;
}

const SYNTH_NOTES: Record<AudioCluesCue, SynthNote[]> = {
  attention: [{ freq: 880, ms: 180 }],
  done: [
    { freq: 880, ms: 140, gapMs: 90 },
    { freq: 587, ms: 320 }, // D5
  ],
};

/**
 * Per-OS default player commands (the `platform` index of
 * resolveCueCommand's step 2). Kept as a plain static table: no runtime
 * BINARY probing — a missing player falls through the documented failure
 * chain (swallowed spawn error → the user points the *_command override at
 * something their box has, e.g. aplay on an ALSA-only system). The linux
 * row documents the files-present case; at runtime resolveCueCommand goes
 * through linuxDefaultCommand(), which may substitute a synthesized tone
 * file (the files-missing case).
 */
export const DEFAULT_CUE_COMMANDS: Record<
  "darwin" | "linux" | "win32",
  Record<AudioCluesCue, string>
> = {
  darwin: {
    attention: "afplay /System/Library/Sounds/Hero.aiff",
    done: "afplay /System/Library/Sounds/Glass.aiff",
  },
  linux: {
    attention: `paplay ${LINUX_SOUND_FILES.attention}`,
    done: `paplay ${LINUX_SOUND_FILES.done}`,
  },
  win32: {
    attention: "powershell -NoProfile -Command [console]::beep(880,400)",
    done: "powershell -NoProfile -Command [console]::beep(660,200)",
  },
};

let synthDir: string | undefined;

/**
 * Write a sequence of sine notes (16-bit mono 44.1 kHz, 5 ms attack / 10 ms
 * release per note, optional silent gaps between notes) to `path`. Pure
 * node:fs — no dependencies.
 * @param {string} path
 * @param {SynthNote[]} notes
 */
function writeToneWav(path: string, notes: SynthNote[]): void {
  const sampleRate = 44100;
  const total = notes.reduce(
    (sum, note) =>
      sum +
      Math.floor((sampleRate * note.ms) / 1000) +
      Math.floor(((note.gapMs ?? 0) * sampleRate) / 1000),
    0,
  );
  const buf = Buffer.alloc(44 + total * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + total * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(total * 2, 40);
  const attack = sampleRate * 0.005;
  const release = sampleRate * 0.01;
  let off = 44;
  for (const note of notes) {
    const n = Math.floor((sampleRate * note.ms) / 1000);
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, i / attack) * Math.min(1, (n - i) / release);
      const s = Math.sin(2 * Math.PI * note.freq * t) * env * 0.5;
      buf.writeInt16LE(Math.round(s * 32767), off);
      off += 2;
    }
    off += Math.floor(((note.gapMs ?? 0) * sampleRate) / 1000) * 2; // zeros
  }
  writeFileSync(path, buf);
}

/**
 * The sound FILE the Linux default for `cue` should play:
 *   - `baseFiles[cue]` when that file exists (the common desktop case),
 *   - otherwise a tone WAV synthesized (once per process) into a fresh
 *     mkdtemp dir under os.tmpdir() — the minimal-box case (WSL2, Debian
 *     slim, CI containers): paplay is present but the optional
 *     sound-theme-freedesktop .oga files are not, and without this the
 *     default would fail SILENTLY (the swallowed spawn error).
 * Never throws: if even the synthesis fails (e.g. read-only tmpdir) it
 * returns `baseFiles[cue]` — the original file, whose playback failure
 * stays a silent no-op as before. `baseFiles` is injectable for tests.
 * @param {AudioCluesCue} cue
 * @param {Record<AudioCluesCue, string>} [baseFiles]
 * @returns {string}
 */
export function linuxSoundFile(
  cue: AudioCluesCue,
  baseFiles: Record<AudioCluesCue, string> = LINUX_SOUND_FILES,
): string {
  if (existsSync(baseFiles[cue])) return baseFiles[cue];
  try {
    synthDir ??= mkdtempSync(join(tmpdir(), "little-coder-audio-clues-"));
    const file = join(synthDir, `${cue}.wav`);
    if (!existsSync(file)) {
      writeToneWav(file, SYNTH_NOTES[cue]);
    }
    return file;
  } catch {
    return baseFiles[cue];
  }
}

/** The full Linux default command: the paplay player + the file above. */
export function linuxDefaultCommand(cue: AudioCluesCue): string {
  return `paplay ${linuxSoundFile(cue)}`;
}

function isSubagentProcess(): boolean {
  return Boolean(
    process.env.LITTLE_CODER_SUBAGENT || process.env.PI_SUBAGENT_DEPTH,
  );
}

/**
 * Read the trust-gated `little_coder.audio_clues` setting for `cwd`
 * (project → global → pkg, project scope only when the repo is trusted).
 * Never throws: any read failure, or a value that is not a plain object,
 * yields all defaults (enabled: true, no command overrides).
 * @param {string} cwd
 */
export function readAudioCluesSettings(cwd: string): AudioCluesSettings {
  let raw: unknown;
  try {
    const r = resolveLittleCoderSettings(cwd);
    const trusted = isProjectTrustedFailClosed(cwd, r.defaultProjectTrust);
    raw = resolveKey(r, "audio_clues", trusted);
  } catch {
    return { ...DEFAULT_AUDIO_CLUES };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_AUDIO_CLUES };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    attentionCommand:
      typeof obj.attention_command === "string" &&
      obj.attention_command.trim().length > 0
        ? obj.attention_command
        : undefined,
    doneCommand:
      typeof obj.done_command === "string" && obj.done_command.trim().length > 0
        ? obj.done_command
        : undefined,
    bell:
      obj.bell === "both" || obj.bell === "only" || obj.bell === "off"
        ? obj.bell
        : "only",
  };
}

/**
 * Resolve the command for one cue: (1) the settings override, (2) the
 * per-OS default table, (3) null (→ BEL only, in playCue).
 * `platform` defaults to process.platform (overridable for tests).
 * @param {AudioCluesCue} cue
 * @param {AudioCluesSettings} settings
 * @param {string} [platform]
 * @returns {string | null}
 */
export function resolveCueCommand(
  cue: AudioCluesCue,
  settings: AudioCluesSettings,
  platform: string = process.platform,
): string | null {
  const override =
    cue === "attention" ? settings.attentionCommand : settings.doneCommand;
  if (override !== undefined) return override;
  // Linux: the freedesktop files are OPTIONAL (see LINUX_SOUND_FILES) —
  // resolve the file at runtime (synthesize when missing) instead of
  // pointing paplay at a file that may not exist.
  if (platform === "linux") return linuxDefaultCommand(cue);
  const table =
    DEFAULT_CUE_COMMANDS[platform as keyof typeof DEFAULT_CUE_COMMANDS];
  return table ? table[cue] : null;
}

/**
 * Play one cue, fire-and-forget, coordinated by the `bell` setting:
 * - "both" — detached spawn (unref, swallowed `error` event) AND the
 *   terminal bell (BEL) written alongside the audio;
 * - "only" — BEL only (it replaces the player when it can be delivered —
 *   the host terminal's visual indicator is driven by BEL, not by audio);
 *   a TUI whose stdout is not a TTY falls back to the player;
 * - "off"  — player only, no BEL.
 * BEL is written only in TUI mode with a TTY stdout. Never throws.
 * @param {AudioCluesCue} cue
 * @param {AudioCluesSettings} settings
 * @param {Pick<ExtensionContext, "mode">} ctx
 */
export function playCue(
  cue: AudioCluesCue,
  settings: AudioCluesSettings,
  ctx: Pick<ExtensionContext, "mode">,
): void {
  if (ctx.mode !== "tui") return; // invariant: TUI only (see header)
  const isTTY = process.stdout.isTTY === true;
  const bellDeliverable = isTTY && settings.bell !== "off";
  // "only" prefers the terminal bell over the player — the player is the
  // fallback for TUIs without a TTY, never played alongside the bell.
  const playerWanted = !(settings.bell === "only" && isTTY);
  if (playerWanted) {
    const command = resolveCueCommand(cue, settings);
    if (command !== null) {
      const parts = command.split(/\s+/).filter((p) => p.length > 0);
      if (parts.length > 0) {
        const child = spawn(parts[0], parts.slice(1), {
          detached: true,
          stdio: "ignore",
        });
        child.on("error", () => {
          // spawn failure (ENOENT: missing player / bad sound path) — silent
          // no-op by design (see header).
        });
        child.unref();
      }
    }
  }
  if (bellDeliverable) {
    process.stdout.write("\x07");
  }
}

/**
 * The command string one cue will actually play for `cwd` under `settings`,
 * or null when the BEL fallback applies (no command resolvable for the
 * platform).
 * @param {string} cwd
 * @param {AudioCluesSettings} settings
 * @param {string} [platform]
 * @returns {string | null}
 */
export function cueDisplay(
  cue: AudioCluesCue,
  settings: AudioCluesSettings,
  platform: string = process.platform,
): string {
  return resolveCueCommand(cue, settings, platform) ?? "(no player — BEL bell)";
}

/**
 * The `/clue` (no args) status line: the effective enabled flag plus the
 * resolved command of each cue.
 * @param {string} cwd
 * @param {string} [platform]
 */
export function describeAudioClues(cwd: string, platform?: string): string {
  const s = readAudioCluesSettings(cwd);
  return [
    `audio clues: ${s.enabled ? "on" : "off"}`,
    `  bell: ${
      s.bell === "only"
        ? "terminal bell only (no audio)"
        : s.bell === "off"
          ? "audio only (no terminal bell)"
          : "audio + terminal bell"
    }`,
    `  attention: ${cueDisplay("attention", s, platform)}`,
    `  done: ${cueDisplay("done", s, platform)}`,
  ].join("\n");
}

/**
 * Persist `little_coder.audio_clues.enabled` in the GLOBAL settings file
 * (the shared locked+atomic writer — see _shared/little-coder-settings.mjs).
 * Never throws; returns `{ ok, path, error }`.
 * @param {boolean} enabled
 */
export async function setAudioCluesEnabledGlobal(
  enabled: boolean,
): Promise<{ ok: boolean; path: string; error?: string }> {
  return updateGlobalSettings((doc) => {
    const lc = doc["little_coder"];
    if (!lc || typeof lc !== "object" || Array.isArray(lc)) {
      doc["little_coder"] = { audio_clues: { enabled } };
      return;
    }
    const lcObj = lc as Record<string, unknown>;
    const ac = lcObj["audio_clues"];
    if (!ac || typeof ac !== "object" || Array.isArray(ac)) {
      lcObj["audio_clues"] = { enabled };
      return;
    }
    (ac as Record<string, unknown>)["enabled"] = enabled;
  });
}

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
