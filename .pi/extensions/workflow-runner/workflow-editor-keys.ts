/**
 * Key-report predicates shared by the TUI workflow editor and its dialog
 * stack (workflow-editor.ts / workflow-editor-dialogs.ts).
 *
 * pi-tui hands the component raw key-report strings; these helpers turn
 * them into the semantic keys the editor understands (enter, escape,
 * tab, arrows, printable characters).
 */

import { decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";

/** The printable character behind a legacy or kitty key report, else
 *  undefined (used for the single-letter action keys). */
export function keyChar(data: string): string | undefined {
  if (data.length === 1) {
    const c = data.charCodeAt(0);
    if (c >= 32 && c < 127) return data;
  }
  return decodeKittyPrintable(data) ?? undefined;
}

export const isEnter = (d: string): boolean => matchesKey(d, "enter");
export const isEscape = (d: string): boolean => matchesKey(d, "escape");
export const isTab = (d: string): boolean => matchesKey(d, "tab");
export const isShiftTab = (d: string): boolean => matchesKey(d, "shift+tab");
export const isUp = (d: string): boolean => matchesKey(d, "up");
export const isDown = (d: string): boolean => matchesKey(d, "down");
export const isLeft = (d: string): boolean => matchesKey(d, "left");
export const isRight = (d: string): boolean => matchesKey(d, "right");
/** `g` toggles the edit surface between its default list and graph views. */
export const isGraphToggle = (d: string): boolean => keyChar(d) === "g";
