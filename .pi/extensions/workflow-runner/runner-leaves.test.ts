import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCodeNode, type CodeNodeResult } from "./code-sandbox.js";
import * as runner from "./runner.js";
import {
  addActiveRun,
  getActiveRun,
  removeActiveRun,
  stopWorkflowRun,
} from "./runner-active.js";
import {
  execAction,
  resolveWorkflowFilePath as resolveActionFilePath,
} from "./runner-actions.js";
import { execCode } from "./runner-code-node.js";
import { renderFencedTask } from "./runner-fencing.js";
import {
  buildIncoming,
  buildOutgoing,
  topoOrder,
  type Edge,
} from "./runner-graph.js";
import type { Exec } from "./runner-types.js";
import { joinNodeValue } from "./runner-utils.js";

vi.mock("./code-sandbox.js", () => ({ runCodeNode: vi.fn() }));

beforeEach(() => {
  vi.mocked(runCodeNode).mockReset();
});

describe("workflow runner leaf boundaries", () => {
  it("preserves the active-run barrel exports and concurrent cleanup semantics", () => {
    expect(runner.getActiveRun).toBe(getActiveRun);
    expect(runner.stopWorkflowRun).toBe(stopWorkflowRun);

    const runKey = `runner-leaf-${randomUUID()}`;
    const first = new AbortController();
    const second = new AbortController();
    addActiveRun(runKey, "first", "wf", first);
    addActiveRun(runKey, "second", "wf", second);
    try {
      expect(getActiveRun(runKey)?.runId).toBe("second");
      expect(stopWorkflowRun(runKey)).toBe(2);
      expect(first.signal.aborted).toBe(true);
      expect(second.signal.aborted).toBe(true);

      removeActiveRun(runKey, "second");
      expect(getActiveRun(runKey)?.runId).toBe("first");
      removeActiveRun(runKey, "first");
      expect(getActiveRun(runKey)).toBeUndefined();
      expect(stopWorkflowRun(runKey)).toBe(0);
    } finally {
      removeActiveRun(runKey, "first");
      removeActiveRun(runKey, "second");
    }
  });

  it("indexes graph edges and detects cycles in the graph leaf", () => {
    const ids = ["a", "b", "c", "d"];
    const edges: Edge[] = [
      { from: "a", to: "b", kind: "normal" },
      { from: "a", to: "c", kind: "map", limit: 2 },
      { from: "b", to: "d", kind: "normal" },
      { from: "c", to: "d", kind: "normal" },
    ];
    const outgoing = buildOutgoing(edges, ids);
    const incoming = buildIncoming(edges, ids);

    expect(outgoing.get("a")).toEqual(edges.slice(0, 2));
    expect(incoming.get("d")?.map((edge) => edge.from)).toEqual(["b", "c"]);
    expect(topoOrder(ids, outgoing)).toEqual(ids);
    expect(
      topoOrder(
        ["a", "b"],
        buildOutgoing(
          [
            { from: "a", to: "b", kind: "normal" },
            { from: "b", to: "a", kind: "normal" },
          ],
          ["a", "b"],
        ),
      ),
    ).toBeNull();
  });

  it("keeps trusted args raw and fences upstream/map values", () => {
    expect(
      renderFencedTask("{{args.q}}", {
        args: { q: "raw input" },
        inputs: {},
        mapMode: false,
      }),
    ).toEqual({ ok: true, text: "raw input" });

    const rendered = renderFencedTask("{{source}}/{{item}}", {
      args: {},
      inputs: { source: "upstream" },
      mapMode: true,
      item: "current",
    });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      const source = rendered.text.match(
        /<source nonce="([^"]+)">([\s\S]*?)<\/source nonce="\1">/,
      );
      const item = rendered.text.match(
        /<item nonce="([^"]+)">([\s\S]*?)<\/item nonce="\1">/,
      );
      expect(source?.[2].trim().split("\n").at(-1)).toBe("upstream");
      expect(item?.[2].trim().split("\n").at(-1)).toBe("current");
    }
    expect(
      renderFencedTask("{{missing}}", {
        args: {},
        inputs: {},
        mapMode: false,
      }),
    ).toEqual({ ok: false, error: "unknown input reference {{missing}}" });
    expect(joinNodeValue(["a", "b"])).toBe("a\nb");
  });

  it("keeps the action leaf behind the runner barrel and renders notifications", async () => {
    expect(runner.resolveWorkflowFilePath).toBe(resolveActionFilePath);
    const notify = vi.fn();
    const exec = {
      args: { name: "world" },
      ctx: { ui: { notify } },
      pi: { events: { emit: vi.fn() } },
      prunedNodes: new Set<string>(),
      rootController: new AbortController(),
    } as unknown as Exec;

    await expect(
      execAction(
        exec,
        "notice",
        { type: "action", action: "notify", message: "hello {{args.name}}" },
        {},
        undefined,
      ),
    ).resolves.toEqual({ ok: true, value: "hello world" });
    expect(notify).toHaveBeenCalledWith("hello world", "info");
  });

  it("converts a rejected sandbox Promise into a code-node failure", async () => {
    vi.mocked(runCodeNode).mockReturnValue(
      Promise.reject(
        new Error("sandbox Promise rejected"),
      ) as unknown as CodeNodeResult,
    );

    await expect(
      execCode(
        { args: {}, settings: { codeNodeTimeoutMs: 50 } },
        { type: "code", code: "(ctx) => ctx.args.x" },
        {},
        undefined,
      ),
    ).resolves.toEqual({
      ok: false,
      error: "sandbox Promise rejected",
    });
  });
});
