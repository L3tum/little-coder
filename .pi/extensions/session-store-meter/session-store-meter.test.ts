import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";

import {
  IN_MEMORY_ESTIMATE_FACTOR,
  addEntries,
  emptyMeasure,
  formatBytes,
  formatMemoryReport,
  measureEntries,
  shouldWarn,
  warnMessage,
} from "./meter.ts";
import { createMockPi } from "../_shared/test-mock.ts";
import type { MockPi, EventHandler } from "../_shared/test-mock.ts";
import {
  registerChildProcess,
  __resetForTests,
} from "../_shared/subprocess.js";
import sessionStoreMeter from "./index.ts";

// ─────────────────────────── meter.ts (pure) ───────────────────────────

describe("measureEntries", () => {
  it("returns zeros for an empty store", () => {
    const m = measureEntries([]);
    expect(m).toEqual({ bytes: 0, count: 0, byType: {} });
  });

  it("aggregates serialized bytes and buckets by entry type", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "abc" } },
      { type: "message", message: { role: "assistant", content: "xyz" } },
      { type: "compaction", summary: "s" },
      "not-an-object",
    ];
    const m = measureEntries(entries);
    expect(m.count).toBe(4);
    expect(m.bytes).toBe(
      entries.reduce((sum, e) => sum + JSON.stringify(e).length, 0),
    );
    expect(m.byType["message"]).toBeGreaterThan(0);
    expect(m.byType["compaction"]).toBeGreaterThan(0);
    expect(m.byType["unknown"]).toBe(JSON.stringify("not-an-object").length);
  });

  it("addEntries increments to the same total as one full measure", () => {
    const entries = [
      { type: "message", message: { content: "one" } },
      { type: "message", message: { content: "two" } },
    ];
    const m = emptyMeasure();
    addEntries(m, [entries[0]]);
    addEntries(m, [entries[1]]);
    expect(m).toEqual(measureEntries(entries));
  });

  it("survives unstringifiable entries (cycles) without throwing", () => {
    const cyclic: Record<string, unknown> = { type: "custom" };
    cyclic.self = cyclic;
    const m = measureEntries([cyclic]);
    expect(m.count).toBe(1);
    expect(m.bytes).toBe(0);
    expect(m.byType["custom"]).toBe(0);
  });
});

describe("formatBytes", () => {
  const cases: Array<[number, string]> = [
    [0, "0B"],
    [512, "512B"],
    [1023, "1023B"],
    [1024, "1KB"],
    [1536, "1.5KB"],
    [1048576, "1MB"],
    [1258291, "1.2MB"],
    [1073741824, "1GB"],
    [21474836480, "20GB"],
    [1099511627776, "1TB"],
  ];
  it.each(cases)("formats %i as %s", (input, expected) => {
    expect(formatBytes(input)).toBe(expected);
  });

  it("rejects invalid input", () => {
    expect(formatBytes(-5)).toBe("0B");
    expect(formatBytes(NaN)).toBe("0B");
    expect(formatBytes(Infinity)).toBe("0B");
  });
});

describe("shouldWarn", () => {
  const T = 1000;
  it("fires exactly on the below→at-or-above edge", () => {
    expect(shouldWarn(999, 1000, T)).toBe(true);
    expect(shouldWarn(0, 1000, T)).toBe(true);
    expect(shouldWarn(500, 999, T)).toBe(false);
    expect(shouldWarn(1000, 2000, T)).toBe(false); // already over
    expect(shouldWarn(2000, 1500, T)).toBe(false); // shrinking
  });

  it("never fires with a zero threshold", () => {
    expect(shouldWarn(0, Number.MAX_SAFE_INTEGER, 0)).toBe(false);
  });
});

describe("warnMessage", () => {
  it("mentions size, /new, and recall", () => {
    const msg = warnMessage(600 * 1024 * 1024, 500);
    expect(msg).toContain("600MB");
    expect(msg).toContain("500MB");
    expect(msg).toContain("/new");
    expect(msg).toContain("/pi-vcc-recall");
  });
});

// ─────────────────────── meter.ts (pure: /memory) ───────────────────────

describe("formatMemoryReport", () => {
  const usage = {
    rss: 512 * 1024 * 1024,
    heapTotal: 256 * 1024 * 1024,
    heapUsed: 128 * 1024 * 1024,
    external: 32 * 1024 * 1024,
    arrayBuffers: 4 * 1024 * 1024,
  };

  it("renders the rss/heap/limit/external/arrayBuffers/store lines", () => {
    const text = formatMemoryReport(
      usage,
      2 * 1024 * 1024 * 1024, // 2GB heap limit
      84 * 1024 * 1024, // 84MB store estimate
      [],
    ).join("\n");
    expect(text).toContain("512MB"); // rss
    expect(text).toContain("128MB"); // heapUsed
    expect(text).toContain("256MB"); // heapTotal
    expect(text).toContain("heap limit");
    expect(text).toContain("2GB"); // v8 heap_size_limit
    expect(text).toContain("32MB"); // external
    expect(text).toContain("4MB"); // arrayBuffers
    expect(text).toContain("84MB"); // session-store estimate
  });

  it("lists live children with name, pid, and elapsed time", () => {
    const children = [
      { name: "subagent", pid: 1234, elapsedMs: 3200 },
      { name: "lsp-server", elapsedMs: 65000 }, // pid missing → "?"
    ];
    const text = formatMemoryReport(usage, 0, 0, children).join("\n");
    expect(text).toContain("live children  2");
    expect(text).toContain("subagent");
    expect(text).toContain("pid 1234");
    expect(text).toContain("up 3s");
    expect(text).toContain("lsp-server");
    expect(text).toContain("pid ?");
    expect(text).toContain("up 1m05s");
  });

  it("renders the zero-children case", () => {
    const text = formatMemoryReport(usage, 0, 0, []).join("\n");
    expect(text).toContain("live children  0");
  });
});

// ─────────────────────── index.ts (wiring) ───────────────────────

interface TestCtx {
  hasUI: boolean;
  ui: { setStatus: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> };
  sessionManager: {
    getSessionFile: () => string;
    getEntries: () => unknown[];
  };
  isIdle?: () => boolean;
  /** Test hook: replace the live entries the meter measures. */
  __setEntries?: (entries: unknown[]) => void;
}

/** A message entry whose serialized size is 30 + contentLen bytes. */
function entryOf(contentLen: number): unknown {
  return {
    type: "message",
    message: { role: "user", content: "x".repeat(contentLen) },
  };
}

const liveBytes = (entries: unknown[]) =>
  entries.reduce(
    (sum, e) => (sum as any) + (JSON.stringify(e)?.length ?? 0),
    0,
  );

/** What the footer should show for a given live-entry byte count. */
const storeLabel = (bytes: number) =>
  `store ${formatBytes(Math.round(bytes * IN_MEMORY_ESTIMATE_FACTOR))}`;

function makeCtx(
  file: string,
  opts?: { hasUI?: boolean; entries?: unknown[] },
): TestCtx {
  const state: { entries: unknown[] } = {
    entries: opts?.entries ?? [
      { type: "message", message: { role: "user", content: "hi" } },
      { type: "compaction", summary: "x".repeat(10) },
    ],
  };
  const ctx: TestCtx = {
    hasUI: opts?.hasUI ?? true,
    ui: { setStatus: vi.fn(), notify: vi.fn() },
    sessionManager: {
      getSessionFile: () => file,
      getEntries: () => state.entries,
    },
  };
  ctx.__setEntries = (entries: unknown[]) => {
    state.entries = entries;
  };
  return ctx;
}

describe("session-store-meter extension", () => {
  let dir: string;
  let file: string;
  let handlers: Record<string, EventHandler[]>;
  let mockPi: MockPi;
  let envWarnMB: string | undefined;

  const fire = (event: string, ctx: TestCtx) => {
    for (const h of handlers[event] ?? []) h({ type: event }, ctx);
  };

  const writeSize = (bytes: number) => {
    writeFileSync(file, "x".repeat(bytes));
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ssm-test-"));
    file = join(dir, "session.jsonl");
    writeSize(0);
    envWarnMB = process.env.LITTLE_CODER_SESSION_STORE_WARN_MB;
    delete process.env.LITTLE_CODER_SESSION_STORE_WARN_MB;
    const mock = createMockPi();
    mockPi = mock.pi;
    handlers = mock.handlers;
    sessionStoreMeter(
      mockPi as unknown as Parameters<typeof sessionStoreMeter>[0],
    );
  });

  afterEach(() => {
    if (envWarnMB !== undefined)
      process.env.LITTLE_CODER_SESSION_STORE_WARN_MB = envWarnMB;
    else delete process.env.LITTLE_CODER_SESSION_STORE_WARN_MB;
    rmSync(dir, { recursive: true, force: true });
  });

  it("shows the estimated in-memory size in the footer after session_start", () => {
    // Footer now measures live entries (the session file is kept full by
    // design after pruning — it is only a fallback proxy).
    const entries = [entryOf(2048)];
    const ctx = makeCtx(file, { entries });
    writeSize(2048);
    fire("session_start", ctx);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "session-store",
      storeLabel(liveBytes(entries) as any),
    );
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("does not re-set an unchanged status", () => {
    const entries = [entryOf(2048)];
    const ctx = makeCtx(file, { entries });
    writeSize(2048);
    fire("session_start", ctx);
    fire("turn_end", ctx); // forced refresh, same size
    expect(ctx.ui.setStatus).toHaveBeenCalledTimes(1);
  });

  it("updates when the store grows (forced turn_end refresh)", () => {
    const ctx = makeCtx(file, { entries: [entryOf(2048)] });
    writeSize(2048);
    fire("session_start", ctx);
    // The store is append-only: a new turn APPENDS an entry (it never
    // rewrites an existing one) — the meter measures the new suffix.
    const grown = [entryOf(2048), entryOf(4096)];
    ctx.__setEntries!(grown);
    fire("turn_end", ctx);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "session-store",
      storeLabel(liveBytes(grown) as any),
    );
  });

  it("measures only appended entries (incremental, no full re-serialize)", () => {
    // Pin the performance contract: a forced refresh with no new entries
    // must NOT re-serialize the store (O(store) every turn is O(n²) over
    // a long session), and a refresh after an append serializes only the
    // suffix. Count serializations via a toJSON hook (JSON.stringify calls
    // it once per measured entry).
    let serializations = 0;
    const counting = (contentLen: number) => ({
      type: "message",
      toJSON() {
        serializations += 1;
        return {
          type: "message",
          message: { role: "user", content: "x".repeat(contentLen) },
        };
      },
    });
    const first = counting(1024);
    const ctx = makeCtx(file, { entries: [first] });
    writeSize(2048);
    fire("session_start", ctx); // full measure: 1 entry serialized
    expect(serializations).toBe(1);

    // Forced refreshes while nothing was appended: zero new serializations.
    fire("turn_end", ctx);
    fire("turn_end", ctx);
    expect(serializations).toBe(1);

    // Append an entry: exactly ONE new serialization (the suffix).
    const second = counting(2048);
    ctx.__setEntries!([first, second]);
    fire("turn_end", ctx);
    expect(serializations).toBe(2);

    // The footer still reflects the FULL store (both entries).
    const expected =
      (JSON.stringify(first)?.length ?? 0) +
      (JSON.stringify(second)?.length ?? 0);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "session-store",
      storeLabel(expected),
    );
  });

  it("drops the estimate when compaction prunes the live entries", () => {
    const full = [entryOf(2048)];
    const ctx = makeCtx(file, { entries: full });
    writeSize(2048);
    fire("session_start", ctx);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "session-store",
      storeLabel(liveBytes(full) as any),
    );
    // The store-prune patch empties pre-compaction payloads in memory:
    // entries stay, content goes. The session file size is unchanged.
    const pruned = [
      { type: "message", message: { role: "user", content: [] } },
      { type: "compaction", summary: "x".repeat(10) },
    ];
    ctx.__setEntries!(pruned);
    fire("session_compact", ctx);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "session-store",
      storeLabel(liveBytes(pruned) as any),
    );
  });

  it("throttles rapid tool_result refreshes", () => {
    const ctx = makeCtx(file, { entries: [entryOf(2048)] });
    writeSize(2048);
    fire("session_start", ctx);
    const setStatusCalls = ctx.ui.setStatus.mock.calls.length;
    writeSize(3072);
    fire("tool_result", ctx); // within THROTTLE_MS of session_start
    expect(ctx.ui.setStatus.mock.calls.length).toBe(setStatusCalls);
  });

  it("warns once when a resumed store is already over the threshold", () => {
    process.env.LITTLE_CODER_SESSION_STORE_WARN_MB = "1"; // 1MB estimate
    // Re-register with the env in place (threshold is read at registration).
    const mock2 = createMockPi();
    const h2 = mock2.handlers;
    sessionStoreMeter(
      mock2.pi as unknown as Parameters<typeof sessionStoreMeter>[0],
    );
    const entries = [entryOf(512 * 1024)]; // ×2.5 → 1.25MB ≥ 1MB
    const ctx = makeCtx(file, { entries });
    for (const h of h2["session_start"] ?? [])
      h({ type: "session_start" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    const [msg, type] = ctx.ui.notify.mock.calls[0];
    expect(type).toBe("warning");
    expect(String(msg)).toContain("/new");
    // Subsequent refreshes do not re-warn.
    for (const h of h2["turn_end"] ?? []) h({ type: "turn_end" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("warns exactly once when the threshold is crossed mid-session", () => {
    process.env.LITTLE_CODER_SESSION_STORE_WARN_MB = "1"; // 1MB estimate
    const mock2 = createMockPi();
    const h2 = mock2.handlers;
    sessionStoreMeter(
      mock2.pi as unknown as Parameters<typeof sessionStoreMeter>[0],
    );
    const small = [entryOf(100 * 1024)]; // ×2.5 → ~256KB < 1MB
    const ctx = makeCtx(file, { entries: small });
    for (const h of h2["session_start"] ?? [])
      h({ type: "session_start" }, ctx);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    // Append-only growth: the crossing entry is a NEW turn's entry.
    const big = [small[0], entryOf(412 * 1024)]; // total ×2.5 → ~1.3MB ≥ 1MB
    ctx.__setEntries!(big);
    for (const h of h2["turn_end"] ?? []) h({ type: "turn_end" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    for (const h of h2["turn_end"] ?? []) h({ type: "turn_end" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("clears the footer status on session_shutdown", () => {
    const ctx = makeCtx(file, { entries: [entryOf(2048)] });
    writeSize(2048);
    fire("session_start", ctx);
    fire("session_shutdown", ctx);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "session-store",
      undefined,
    );
  });

  it("clears the footer status before a session switch", () => {
    const ctx = makeCtx(file, { entries: [entryOf(2048)] });
    writeSize(2048);
    fire("session_start", ctx);
    fire("session_before_switch", ctx);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "session-store",
      undefined,
    );
  });

  it("is a no-op for contexts without UI", () => {
    const ctx = makeCtx(file, { hasUI: false, entries: [entryOf(2048)] });
    writeSize(2048);
    expect(() => fire("session_start", ctx)).not.toThrow();
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it("falls back to the last known size when the session file disappears", () => {
    const entries = [entryOf(2048)];
    const ctx = makeCtx(file, { entries });
    writeSize(2048);
    fire("session_start", ctx);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "session-store",
      storeLabel(liveBytes(entries) as any),
    );
    rmSync(file);
    // Forced refresh must not crash and must not reset the display to 0.
    expect(() => fire("turn_end", ctx)).not.toThrow();
    expect(ctx.ui.setStatus).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for an empty session (no entries, no file)", () => {
    writeSize(0);
    const ctx = makeCtx(file, { entries: [] });
    fire("session_start", ctx);
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it("registers a /store command with a per-type breakdown", async () => {
    writeSize(2048);
    const registered = mockPi.registerCommand?.mock.calls;
    expect(registered?.[0]?.[0]).toBe("store");
    const { handler } = registered![0][1] as {
      description: string;
      handler: (args: string, ctx: unknown) => Promise<void>;
    };
    const ctx = makeCtx(file);
    await handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalled();
    const text = String(ctx.ui.notify.mock.calls[0][0]);
    expect(text).toContain("live bytes");
    expect(text).toContain("in-memory");
    expect(text).toContain("session file");
    expect(text).toContain("message");
    expect(text).toContain("compaction");
    expect(text).toContain(file);
  });

  // ---------------------------------------------------------------------------
  // /memory command (registration + handler render)
  // ---------------------------------------------------------------------------

  describe("/memory command", () => {
    /** Minimal child-process stand-in for the shared registry. */
    const childStub = (pid: number) =>
      ({ pid, once: vi.fn() }) as unknown as ChildProcess;

    let memoryUsageSpy: any;

    beforeEach(() => {
      memoryUsageSpy = vi.spyOn(process, "memoryUsage").mockReturnValue({
        rss: 512 * 1024 * 1024,
        heapTotal: 256 * 1024 * 1024,
        heapUsed: 128 * 1024 * 1024,
        external: 32 * 1024 * 1024,
        arrayBuffers: 4 * 1024 * 1024,
      });
      // Seed the shared (globalThis-backed) subprocess registry with a live
      // child — the same store every module instance reads.
      registerChildProcess(childStub(7777), "probe-child", ["--flag"]);
    });

    afterEach(() => {
      memoryUsageSpy.mockRestore();
      __resetForTests();
    });

    it("is registered next to /store", () => {
      const names = (mockPi.registerCommand?.mock.calls ?? []).map(
        (c) => c[0] as string,
      );
      expect(names).toEqual(["store", "memory"]);
    });

    it("renders the report: mocked memoryUsage, store estimate, seeded-registry children", async () => {
      const call = (mockPi.registerCommand?.mock.calls ?? []).find(
        (c) => c[0] === "memory",
      )!;
      const { handler } = call[1] as {
        description: string;
        handler: (args: string, ctx: unknown) => Promise<void>;
      };
      const ctx = makeCtx(file, { entries: [entryOf(2048)] });
      await handler("", ctx);

      expect(memoryUsageSpy).toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
      const [text, kind] = ctx.ui.notify.mock.calls[0];
      expect(kind).toBe("info");
      const out = String(text);
      expect(out).toContain("512MB"); // rss (from the mocked memoryUsage)
      expect(out).toContain("128MB"); // heapUsed
      expect(out).toContain("heap limit");
      expect(out).toContain("session store"); // same estimate path as /store
      expect(out).toContain("probe-child"); // child from the seeded registry
      expect(out).toContain("pid 7777");
    });

    it("renders zero live children when the registry is empty", async () => {
      __resetForTests(); // drop the seeded child
      const call = (mockPi.registerCommand?.mock.calls ?? []).find(
        (c) => c[0] === "memory",
      )!;
      const { handler } = call[1] as {
        description: string;
        handler: (args: string, ctx: unknown) => Promise<void>;
      };
      const ctx = makeCtx(file, { entries: [entryOf(2048)] });
      await handler("", ctx);
      const out = String(ctx.ui.notify.mock.calls[0][0]);
      expect(out).toContain("live children  0");
    });
  });
});

describe("session-store-meter disabled", () => {
  it("registers nothing when LITTLE_CODER_NO_SESSION_STORE_METER=1", async () => {
    const prev = process.env.LITTLE_CODER_NO_SESSION_STORE_METER;
    process.env.LITTLE_CODER_NO_SESSION_STORE_METER = "1";
    try {
      vi.resetModules();
      const mod = await import("./index.ts");
      const mock = createMockPi();
      mod.default(mock.pi as unknown as Parameters<typeof mod.default>[0]);
      expect(mock.handlers).toEqual({});
      expect(mock.pi.registerCommand).not.toHaveBeenCalled();
    } finally {
      if (prev !== undefined)
        process.env.LITTLE_CODER_NO_SESSION_STORE_METER = prev;
      else delete process.env.LITTLE_CODER_NO_SESSION_STORE_METER;
      vi.resetModules();
    }
  });
});
