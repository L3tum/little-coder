import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRenderScheduler,
  type RenderScheduler,
} from "./render-scheduler.ts";

// The footer re-render path (index.ts) funnels every status invalidation
// through this scheduler, so its coalescing/cancel semantics gate how often
// the O(new-tail) layout recompute runs.

describe("createRenderScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeScheduler(
    render?: () => void,
    defaultDelayMs = 33,
  ): { scheduler: RenderScheduler; render: ReturnType<typeof vi.fn> } {
    const r = render ?? vi.fn();
    return {
      scheduler: createRenderScheduler(r, defaultDelayMs),
      render: r,
    } as any;
  }

  it("fires the render once after the default delay", () => {
    const { scheduler, render } = makeScheduler();
    scheduler.schedule();
    expect(render).not.toHaveBeenCalled();
    vi.advanceTimersByTime(32);
    expect(render).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("coalesces schedules issued before the first fire into one render", () => {
    const { scheduler, render } = makeScheduler();
    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule(0); // a pending timer already exists → ignored
    vi.advanceTimersByTime(33);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("schedules a new render after the previous one fired", () => {
    const { scheduler, render } = makeScheduler();
    scheduler.schedule();
    vi.advanceTimersByTime(33);
    expect(render).toHaveBeenCalledTimes(1);
    scheduler.schedule();
    expect(render).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(33);
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("honors a custom default delay", () => {
    const { scheduler, render } = makeScheduler(undefined, 500);
    scheduler.schedule();
    vi.advanceTimersByTime(499);
    expect(render).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("cancel() drops the pending render", () => {
    const { scheduler, render } = makeScheduler();
    scheduler.schedule();
    scheduler.cancel();
    vi.advanceTimersByTime(10_000);
    expect(render).not.toHaveBeenCalled();
  });

  it("cancel() with no pending timer is a no-op, and a later schedule works", () => {
    const { scheduler, render } = makeScheduler();
    scheduler.cancel();
    scheduler.schedule();
    vi.advanceTimersByTime(33);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("schedule() after cancel() restarts the timer", () => {
    const { scheduler, render } = makeScheduler();
    scheduler.schedule();
    vi.advanceTimersByTime(10);
    scheduler.cancel();
    scheduler.schedule(); // new timer: fires 33 ms from here (t=43)
    vi.advanceTimersByTime(32);
    expect(render).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(render).toHaveBeenCalledTimes(1);
  });
});
