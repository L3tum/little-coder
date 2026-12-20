/**
 * Audio cues engine — cue command resolution, the Linux synth fallback,
 * settings read/write, and `playCue` (detached player + terminal bell).
 *
 * Moved out of the audio-clues extension (which still owns the event
 * handlers + `/clue` command and re-exports this whole surface) because
 * permission-gate and security ring the SAME attention cue for their
 * ask/security prompts, and importing it meant extension→extension
 * `index.ts` edges. The TUI-only + never-throw invariants documented in
 * the audio-clues extension header apply to every symbol here.
 *
 * JITI NOTE: `synthDir` (the once-per-process mkdtemp dir for synthesized
 * WAVs) is module-scope MUTABLE state consumed from more than one
 * extension, so it lives on globalThis (`__littleCoderAudioCluesSynthDir`)
 * — per-importer jiti copies would otherwise synthesize separate temp
 * dirs (repo idiom: `__littleCoderSubprocessRegistry` in
 * _shared/subprocess.ts). Everything else here is pure or reads settings
 * fresh per call.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  resolveKey,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "./little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "./project-trust.mjs";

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

// The once-per-process synthesized-tone dir, shared across every jiti
// module copy via globalThis (see the module header). Undefined until the
// first synth; a failed synth (read-only tmpdir) leaves it undefined
// exactly like the pre-move `let` did.
const AUDIO_CLUES_SYNTH_DIR_GLOBAL_KEY = "__littleCoderAudioCluesSynthDir";

function synthDir(): string | undefined {
  return (globalThis as Record<string, unknown>)[
    AUDIO_CLUES_SYNTH_DIR_GLOBAL_KEY
  ] as string | undefined;
}

/** Test hook: the shared backing store value (seed/assert the dedup). */
export function __getAudioCluesSynthDir(): string | undefined {
  return synthDir();
}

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
    if (synthDir() === undefined) {
      (globalThis as Record<string, unknown>)[
        AUDIO_CLUES_SYNTH_DIR_GLOBAL_KEY
      ] = mkdtempSync(join(tmpdir(), "little-coder-audio-clues-"));
    }
    const file = join(synthDir()!, `${cue}.wav`);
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
