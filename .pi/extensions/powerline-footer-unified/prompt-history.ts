import { isRecord } from "./gather.ts";

// ═══════════════════════════════════════════════════════════════════════════
// Editor prompt history (globalThis-scoped so it survives editor swaps)
// ═══════════════════════════════════════════════════════════════════════════

const PROMPT_HISTORY_LIMIT = 100;
const PROMPT_HISTORY_TRACKED = Symbol.for("powerlinePromptHistoryTracked");
const PROMPT_HISTORY_STATE_KEY = Symbol.for("powerlinePromptHistoryState");

type PromptHistoryState = { savedPromptHistory: string[] };

// Structural surface of the editor needed by the prompt-history helpers.
// pi's Editor keeps `history`/`addToHistory` private, so the helpers work
// against this minimal shape instead of the class type.
interface PromptHistoryEditor {
  history?: unknown;
  addToHistory?: (text: string) => void;
  [key: symbol]: unknown;
}

function isPromptHistoryState(value: unknown): value is PromptHistoryState {
  return (
    isRecord(value) &&
    Array.isArray(value.savedPromptHistory) &&
    value.savedPromptHistory.every((entry) => typeof entry === "string")
  );
}

export function getPromptHistoryState(): PromptHistoryState {
  const existing = Reflect.get(globalThis, PROMPT_HISTORY_STATE_KEY);
  if (isPromptHistoryState(existing)) {
    return existing;
  }

  const state: PromptHistoryState = { savedPromptHistory: [] };
  Reflect.set(globalThis, PROMPT_HISTORY_STATE_KEY, state);
  return state;
}

export function readPromptHistory(editor: unknown): string[] {
  const history = (editor as PromptHistoryEditor | null | undefined)?.history;
  if (!Array.isArray(history)) return [];

  const normalized: string[] = [];
  for (const entry of history) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (normalized.length > 0 && normalized[normalized.length - 1] === trimmed)
      continue;
    normalized.push(trimmed);
    if (normalized.length >= PROMPT_HISTORY_LIMIT) break;
  }

  return normalized;
}

export function snapshotPromptHistory(editor: unknown): void {
  const history = readPromptHistory(editor);
  if (history.length > 0) {
    getPromptHistoryState().savedPromptHistory = [...history];
  }
}

export function restorePromptHistory(editor: unknown): void {
  const { savedPromptHistory } = getPromptHistoryState();
  const addToHistory = (editor as PromptHistoryEditor | null | undefined)
    ?.addToHistory;
  if (!savedPromptHistory.length || typeof addToHistory !== "function") return;

  for (let i = savedPromptHistory.length - 1; i >= 0; i--) {
    addToHistory(savedPromptHistory[i]);
  }
}

export function trackPromptHistory(editor: unknown): void {
  if (!editor) return;
  const target = editor as PromptHistoryEditor;
  if (typeof target.addToHistory !== "function") return;
  if (target[PROMPT_HISTORY_TRACKED]) {
    snapshotPromptHistory(editor);
    return;
  }

  const originalAddToHistory = target.addToHistory.bind(target);
  target.addToHistory = (text: string) => {
    originalAddToHistory(text);
    snapshotPromptHistory(editor);
  };
  target[PROMPT_HISTORY_TRACKED] = true;
  snapshotPromptHistory(editor);
}
