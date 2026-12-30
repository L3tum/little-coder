import { describe, expect, it, vi } from "vitest";
import {
  installFullTranscriptPatch,
  newestCompaction,
  planFullTranscriptRender,
  repruneAfterFullRender,
  type FullTranscriptPatch,
} from "./index.ts";

interface Entry {
  id: string;
  type: string;
  firstKeptEntryId?: string;
}

function e(id: string, type = "message", extra = {}): Entry {
  return { id, type, ...extra };
}

const alwaysOn: FullTranscriptPatch = {
  enabled: () => true,
  isCompactionSummary: (m) =>
    typeof m === "object" &&
    m !== null &&
    (m as { role?: unknown }).role === "compactionSummary",
};

describe("newestCompaction", () => {
  it("finds the last compaction on the branch", () => {
    const branch = [
      e("1"),
      e("c1", "compaction"),
      e("2"),
      e("c2", "compaction"),
      e("3"),
    ];
    expect(newestCompaction(branch)?.id).toBe("c2");
    expect(newestCompaction([e("1")])).toBeNull();
  });
});

describe("planFullTranscriptRender", () => {
  it("renders the full branch when the store has it", () => {
    const store = { getBranch: () => [e("a"), e("b"), e("c")] };
    const plan = planFullTranscriptRender(store, [e("c")]);
    expect(plan.entries.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(plan.rehydrated).toBe(false);
  });

  it("falls back to the passed entries without a usable branch", () => {
    const fallback = [e("x")];
    expect(planFullTranscriptRender(undefined, fallback).entries).toBe(
      fallback,
    );
    expect(
      planFullTranscriptRender({ getBranch: () => [] }, fallback).entries,
    ).toBe(fallback);
    expect(planFullTranscriptRender({} as never, fallback).entries).toBe(
      fallback,
    );
  });

  it("rehydrates a pruned store before rendering the full branch", () => {
    const rehydrate = vi.fn(() => {
      store._lcPruned = 0;
    });
    const store = {
      getBranch: () => [e("a"), e("b")],
      _lcPruned: 5,
      _lcRehydrate: rehydrate,
    };
    const plan = planFullTranscriptRender(store, [e("b")]);
    expect(rehydrate).toHaveBeenCalledOnce();
    expect(plan.rehydrated).toBe(true);
    expect(plan.entries.map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("a failed rehydration still renders the branch and skips re-pruning", () => {
    const store = {
      getBranch: () => [e("a")],
      _lcPruned: 2,
      _lcRehydrate: () => {
        throw new Error("file unreadable");
      },
    };
    const plan = planFullTranscriptRender(store, []);
    expect(plan.entries.map((x) => x.id)).toEqual(["a"]);
    expect(plan.rehydrated).toBe(false);
  });
});

describe("repruneAfterFullRender", () => {
  it("re-prunes at the newest compaction's keep boundary", () => {
    const prune = vi.fn();
    const store = {
      getBranch: () => [
        e("1"),
        e("c1", "compaction", { firstKeptEntryId: "2" }),
        e("2"),
      ],
      _lcPruneBeforeCompaction: prune,
    };
    repruneAfterFullRender(store);
    expect(prune).toHaveBeenCalledWith("2");
  });

  it("passes the synthetic keep id when the compaction keeps nothing", () => {
    const prune = vi.fn();
    const store = {
      getBranch: () => [e("1"), e("c1", "compaction")],
      _lcPruneBeforeCompaction: prune,
    };
    repruneAfterFullRender(store);
    expect(prune).toHaveBeenCalledWith("");
  });

  it("is a no-op without a compaction or the pruning surface, and never throws", () => {
    repruneAfterFullRender({ getBranch: () => [e("1")] });
    repruneAfterFullRender({});
    expect(() =>
      repruneAfterFullRender({
        getBranch: () => {
          throw new Error("boom");
        },
        _lcPruneBeforeCompaction: () => {
          throw new Error("boom");
        },
      }),
    ).not.toThrow();
  });
});

describe("installFullTranscriptPatch", () => {
  function harness(opts?: {
    enabled?: boolean;
    store?: ReturnType<typeof makeStore>;
  }) {
    const rendered: Entry[][] = [];
    const added: unknown[] = [];
    const notices: unknown[] = [];
    const proto: Record<string, any> = {
      renderSessionEntries(entries: Entry[]) {
        rendered.push(entries);
      },
      addMessageToChat(message: unknown) {
        added.push(message);
      },
      addCompactionCostNotice(notice: unknown) {
        notices.push(notice);
      },
    };
    const applied = installFullTranscriptPatch(proto, {
      ...alwaysOn,
      enabled: () => opts?.enabled ?? true,
    });
    const self = Object.create(proto);
    self.sessionManager = opts?.store;
    return { proto, self, rendered, added, notices, applied };
  }

  function makeStore(branch: Entry[], pruned = 0) {
    const calls = { rehydrate: 0, prune: [] as string[] };
    return {
      calls,
      store: {
        getBranch: () => branch,
        _lcPruned: pruned,
        _lcRehydrate: () => {
          calls.rehydrate++;
        },
        _lcPruneBeforeCompaction: (keep: string) => {
          calls.prune.push(keep);
        },
      },
    };
  }

  it("replaces context-window entries with the full branch", () => {
    const h = harness({ store: makeStore([e("a"), e("b")]).store } as any);
    expect(h.applied).toBe(true);
    h.proto.renderSessionEntries.call(h.self, [e("b")]);
    expect(h.rendered).toEqual([
      [
        expect.objectContaining({ id: "a" }),
        expect.objectContaining({ id: "b" }),
      ],
    ]);
  });

  it("passes entries through when disabled", () => {
    const h = harness({
      enabled: false,
      store: makeStore([e("a"), e("b")]).store,
    } as any);
    const passed = [e("b")];
    h.proto.renderSessionEntries.call(h.self, passed);
    expect(h.rendered[0]).toBe(passed);
  });

  it("rehydrates and re-prunes around a render of a pruned store", () => {
    const { store, calls } = makeStore(
      [e("1"), e("c1", "compaction", { firstKeptEntryId: "2" }), e("2")],
      3,
    );
    const h = harness({ store } as any);
    h.proto.renderSessionEntries.call(h.self, [e("c1"), e("2")]);
    expect(calls.rehydrate).toBe(1);
    expect(calls.prune).toEqual(["2"]);
  });

  it("suppresses the compaction summary + cost appended in the same pass, then re-arms off", () => {
    const h = harness({ store: makeStore([e("a")]).store } as any);
    h.proto.renderSessionEntries.call(h.self, []);
    // compaction_end appends synchronously right after the render:
    h.proto.addMessageToChat.call(h.self, {
      role: "compactionSummary",
      summary: "s",
    });
    h.proto.addCompactionCostNotice.call(h.self, { usage: {} });
    expect(h.added).toEqual([]);
    expect(h.notices).toEqual([]);
    // the guard releases on the next microtask; later messages pass.
    return Promise.resolve().then(() => {
      h.proto.addMessageToChat.call(h.self, { role: "user" });
      h.proto.addMessageToChat.call(h.self, {
        role: "compactionSummary",
        summary: "later",
      });
      expect(h.added).toHaveLength(2);
    });
  });

  it("messages rendered DURING the bulk render are never suppressed", () => {
    const proto: Record<string, any> = {
      renderSessionEntries(this: Record<string, any>, _entries: Entry[]) {
        // renderSessionItems appends inline through addMessageToChat
        this.addMessageToChat({ role: "compactionSummary", summary: "kept" });
      },
      addMessageToChat(this: Record<string, any>, message: unknown) {
        (this.seen ??= []).push(message);
      },
    };
    installFullTranscriptPatch(proto, alwaysOn);
    const self: Record<string, any> = Object.create(proto);
    self.sessionManager = { getBranch: () => [e("a")] };
    proto.renderSessionEntries.call(self, []);
    expect(self.seen).toHaveLength(1);
  });

  it("is idempotent", () => {
    const h = harness();
    expect(
      installFullTranscriptPatch(h.proto, {
        ...alwaysOn,
        enabled: () => false,
      }),
    ).toBe(false);
  });

  it("refuses a prototype without the render method", () => {
    expect(installFullTranscriptPatch({}, alwaysOn)).toBe(false);
  });
});
