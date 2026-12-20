// Side-table behavior of the moved audio cluster (the jiti rule): the
// once-per-process synth dir must live on globalThis
// (`__littleCoderAudioCluesSynthDir`) so every jiti module copy (audio-clues
// itself, permission-gate, security) synthesizes into the SAME dir —
// module-scope state imported across an extension boundary is per-importer
// (see the module header of _shared/audio-cues.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __getAudioCluesSynthDir, linuxSoundFile } from "./audio-cues.ts";

const GLOBAL_KEY = "__littleCoderAudioCluesSynthDir";
const MISSING = {
  attention: join(tmpdir(), "little-coder-audio-cues-absent-a.wav"),
  done: join(tmpdir(), "little-coder-audio-cues-absent-d.wav"),
};

describe("audio-cues synthDir lives on globalThis (shared across jiti copies)", () => {
  let seededDir: string;
  const savedValue = () => (globalThis as Record<string, unknown>)[GLOBAL_KEY];

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[GLOBAL_KEY];
    seededDir = mkdtempSync(join(tmpdir(), "ac-synth-"));
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[GLOBAL_KEY];
    rmSync(seededDir, { recursive: true, force: true });
  });

  it("synthesizes into a pre-seeded globalThis dir (another copy created it)", () => {
    (globalThis as Record<string, unknown>)[GLOBAL_KEY] = seededDir;
    const file = linuxSoundFile("attention", MISSING);
    expect(file).toBe(join(seededDir, "attention.wav"));
    expect(existsSync(file)).toBe(true);
    // Valid WAV landed in the SEEDED dir, not a fresh mkdtemp one.
    const magic = readFileSync(file).subarray(0, 12).toString("ascii");
    expect(magic.startsWith("RIFF")).toBe(true);
    expect(magic.slice(8)).toBe("WAVE");
    expect(__getAudioCluesSynthDir()).toBe(seededDir);
  });

  it("first synth publishes the dir on globalThis; later calls reuse it", () => {
    expect(savedValue()).toBeUndefined();
    const first = linuxSoundFile("done", MISSING);
    const dir = savedValue() as string;
    expect(typeof dir).toBe("string");
    expect(first).toBe(join(dir, "done.wav"));
    // Second call: same dir (no second mkdtemp), file reused.
    const second = linuxSoundFile("attention", MISSING);
    expect(second).toBe(join(dir, "attention.wav"));
  });

  it("an unreachable seeded dir falls back to the base file without crashing", () => {
    // Mirrors the pre-move catch semantics: synth failure → base path.
    (globalThis as Record<string, unknown>)[GLOBAL_KEY] = join(
      seededDir,
      "does-not-exist",
    );
    const result = linuxSoundFile("attention", MISSING);
    expect(result).toBe(MISSING.attention);
  });
});
