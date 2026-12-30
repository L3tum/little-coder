// Browser globals published by the classic-script dashboard helpers.
// These files intentionally communicate through window rather than imports
// because the pages use CSP-compliant classic scripts.
export {};

declare global {
  interface WfHistoryInstance {
    readonly canUndo: boolean;
    readonly canRedo: boolean;
    reset(doc: object): void;
    commit(doc: object): boolean;
    undo(): object | null;
    redo(): object | null;
  }

  interface WfHistoryConstructor {
    new (options?: { cap?: number }): WfHistoryInstance;
  }

  var esc: (value: unknown) => string;
  var WfHistory: WfHistoryConstructor;

  interface Window {
    esc: (value: unknown) => string;
    WfHistory: WfHistoryConstructor;
    layoutGraph: (doc: object) => unknown;
    computeTailSet: (
      members: Array<{ pid: number }>,
      currentTails: Set<number>,
      activitySeq: Map<number, number>,
      focusedPid: number | null,
    ) => Set<number>;
    sig: (...fields: unknown[]) => string;
    __wf: Record<string, unknown>;
  }
}
