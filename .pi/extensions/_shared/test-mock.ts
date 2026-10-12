import { vi } from "vitest";

export type EventHandler = (...args: unknown[]) => unknown;

export interface MockHandlers {
  [event: string]: EventHandler[];
}

/**
 * Minimal in-memory event bus mirroring the host's EventBus (a plain
 * EventEmitter wrapper): emit is SYNCHRONOUS, in the same order the host
 * delivers. `emitted` records every emit for assertions.
 */
export interface MockEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
  clear(): void;
  emitted: Array<{ channel: string; data: unknown }>;
}

export function createMockEventBus(): MockEventBus {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const emitted: Array<{ channel: string; data: unknown }> = [];
  return {
    emitted,
    emit(channel, data) {
      emitted.push({ channel, data });
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
    on(channel, handler) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
    clear() {
      listeners.clear();
      emitted.length = 0;
    },
  };
}

export interface MockPi {
  on: (event: string, handler: EventHandler) => void;
  events: MockEventBus;
  sendUserMessage?: ReturnType<typeof vi.fn>;
  registerShortcut?: ReturnType<typeof vi.fn>;
  unregisterShortcut?: ReturnType<typeof vi.fn>;
  registerCommand?: ReturnType<typeof vi.fn>;
}

export function createMockPi(): {
  pi: MockPi;
  handlers: MockHandlers;
} {
  const handlers: MockHandlers = {};
  const pi: MockPi = {
    on: (event: string, handler: EventHandler) => {
      (handlers[event] ??= []).push(handler);
    },
    events: createMockEventBus(),
    sendUserMessage: vi.fn(),
    registerShortcut: vi.fn(),
    unregisterShortcut: vi.fn(),
    registerCommand: vi.fn(),
  };
  return { pi, handlers };
}
