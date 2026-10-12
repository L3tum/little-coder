import { describe, expect, it } from "vitest";
import {
  DELEGATION_TIMING_CHANNEL,
  emitDelegationEnd,
  emitDelegationStart,
  emitDelegationWait,
  parseDelegationTimingEvent,
} from "./delegation-timing.ts";

function makeBus() {
  const emitted: Array<{ channel: string; data: unknown }> = [];
  return {
    emitted,
    events: {
      emit: (channel: string, data: unknown) => {
        emitted.push({ channel, data });
      },
    },
  };
}

describe("emitters", () => {
  it("emit start with command + label on the shared channel", () => {
    const bus = makeBus();
    emitDelegationStart(bus, "r-1", "pipeline", "review", "themed code review");
    expect(bus.emitted).toEqual([
      {
        channel: DELEGATION_TIMING_CHANNEL,
        data: {
          kind: "start",
          runId: "r-1",
          source: "pipeline",
          command: "review",
          label: "themed code review",
        },
      },
    ]);
  });

  it("emit start without optional fields omits them", () => {
    const bus = makeBus();
    emitDelegationStart(bus, "r-2", "workflow");
    expect(bus.emitted[0].data).toEqual({
      kind: "start",
      runId: "r-2",
      source: "workflow",
    });
  });

  it("emit end and wait", () => {
    const bus = makeBus();
    emitDelegationEnd(bus, "r-3", "workflow");
    emitDelegationWait(bus, "r-3", "workflow", true);
    emitDelegationWait(bus, "r-3", "workflow", false);
    expect(bus.emitted.map((e) => e.data)).toEqual([
      { kind: "end", runId: "r-3", source: "workflow" },
      { kind: "wait", runId: "r-3", source: "workflow", on: true },
      { kind: "wait", runId: "r-3", source: "workflow", on: false },
    ]);
    for (const e of bus.emitted)
      expect(e.channel).toBe(DELEGATION_TIMING_CHANNEL);
  });

  it("a host without an event bus degrades to a no-op", () => {
    expect(() => {
      emitDelegationStart({}, "r-4", "pipeline");
      emitDelegationEnd({ events: null }, "r-4", "pipeline");
    }).not.toThrow();
  });

  it("an emitting bus that throws never breaks the emitter", () => {
    const throwing = {
      events: {
        emit: () => {
          throw new Error("bus exploded");
        },
      },
    };
    expect(() =>
      emitDelegationStart(throwing, "r-5", "workflow"),
    ).not.toThrow();
    expect(() =>
      emitDelegationWait(throwing, "r-5", "workflow", true),
    ).not.toThrow();
  });
});

describe("parseDelegationTimingEvent", () => {
  it("accepts a well-formed start (with and without display fields)", () => {
    expect(
      parseDelegationTimingEvent({
        kind: "start",
        runId: "r-1",
        source: "pipeline",
        command: "deep-plan",
        label: "plan for X",
      }),
    ).toEqual({
      kind: "start",
      runId: "r-1",
      source: "pipeline",
      command: "deep-plan",
      label: "plan for X",
    });
    expect(
      parseDelegationTimingEvent({
        kind: "start",
        runId: "r-1",
        source: "workflow",
      }),
    ).toEqual({ kind: "start", runId: "r-1", source: "workflow" });
  });

  it("accepts a well-formed end and wait", () => {
    expect(
      parseDelegationTimingEvent({
        kind: "end",
        runId: "r-1",
        source: "workflow",
      }),
    ).toEqual({ kind: "end", runId: "r-1", source: "workflow" });
    expect(
      parseDelegationTimingEvent({
        kind: "wait",
        runId: "r-1",
        source: "workflow",
        on: true,
      }),
    ).toEqual({ kind: "wait", runId: "r-1", source: "workflow", on: true });
  });

  it("bounds runId / command / label lengths", () => {
    const longRunId = "r".repeat(201);
    expect(
      parseDelegationTimingEvent({
        kind: "end",
        runId: longRunId,
        source: "pipeline",
      }),
    ).toBeNull();
    const longLabel = "l".repeat(500);
    const parsed = parseDelegationTimingEvent({
      kind: "start",
      runId: "r-1",
      source: "pipeline",
      label: longLabel,
    });
    expect(parsed).not.toBeNull();
    if (parsed?.kind === "start") {
      expect(parsed.label).toHaveLength(200);
    }
  });

  it("drops empty-string display fields instead of carrying them", () => {
    const parsed = parseDelegationTimingEvent({
      kind: "start",
      runId: "r-1",
      source: "pipeline",
      command: "",
      label: "",
    });
    expect(parsed).toEqual({ kind: "start", runId: "r-1", source: "pipeline" });
  });

  it("rejects malformed payloads", () => {
    const bad: unknown[] = [
      null,
      undefined,
      "string",
      42,
      [],
      {},
      { kind: "start" },
      { kind: "start", runId: "" },
      { kind: "start", runId: "r-1" }, // missing source
      { kind: "start", runId: "r-1", source: "other" },
      { kind: "start", runId: 42, source: "pipeline" },
      { kind: "bogus", runId: "r-1", source: "pipeline" },
      { kind: "end" },
      { kind: "end", runId: "r-1", source: "other" },
      { kind: "wait", runId: "r-1", source: "pipeline" }, // missing on
      { kind: "wait", runId: "r-1", source: "pipeline", on: "yes" },
      { kind: "wait", runId: "r-1", source: "pipeline", on: null },
    ];
    for (const data of bad) {
      expect(parseDelegationTimingEvent(data), JSON.stringify(data)).toBeNull();
    }
  });
});
