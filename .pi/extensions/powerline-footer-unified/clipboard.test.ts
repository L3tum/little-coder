// Tests for clipboard.ts — the non-blocking system-clipboard write.
//
// Contract under test:
//   - copyClipboardText() never rejects and never blocks the event loop:
//     async spawn, 1 s timeout per candidate, SIGKILL when a tool stalls.
//   - Linux candidates are probed in order: wl-copy (WAYLAND_DISPLAY), then
//     xclip, xsel (DISPLAY). A working proc backend is cached and reused for
//     every subsequent copy.
//   - A probe that exhausts all candidates is NOT cached: that copy falls
//     back to OSC 52, copies within the 15 s re-probe cooldown skip probing
//     entirely, and after the window local tools are probed again.
//   - OSC 52 is cached only when policy chose it (remote SSH/Mosh session,
//     or headless with zero local candidates).
//   - OSC 52 resolves false (without writing) when stdout is not a TTY, or
//     when the base64 payload exceeds 100_000 chars.
//   - Copies serialize through an internal tail: a copy started while the
//     previous one is still probing waits for it instead of double-probing.
//
// `node:child_process` is mocked: each test drives the spawned process's
// behavior (hang vs. clean exit vs. ENOENT error). The module is
// re-imported per test (vi.resetModules) so its internal cache
// (detected / lastProbeFailedAt / copyTail) starts clean.
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

const spawned: string[][] = vi.hoisted(() => []);
let spawnBehavior: ((cmd: string, args: string[]) => any) | null = vi.hoisted(
  () => null,
);

vi.mock("node:child_process", () => ({
  spawn: (cmd: string, args: string[]) => {
    spawned.push([cmd, ...(args ?? [])]);
    return spawnBehavior ? spawnBehavior(cmd, args) : hangProc();
  },
}));

/** A proc that never exits — models a hanging xclip/xsel/wl-copy. */
function hangProc(): any {
  const proc: any = {
    stdin: { on: () => {}, write: () => {}, end: () => {} },
    on: () => proc, // never emits "close"
    kill: vi.fn(),
  };
  return proc;
}

/** A proc that exits 0 once stdin is ended. */
function okProc(): any {
  const listeners: Record<string, Array<(...a: any[]) => void>> = {};
  const proc: any = {
    stdin: {
      on: () => {},
      write: () => {},
      end: () => {
        queueMicrotask(() => (listeners["close"] ?? []).forEach((f) => f(0)));
      },
    },
    on(ev: string, fn: (...a: any[]) => void) {
      (listeners[ev] ??= []).push(fn);
      return proc;
    },
    kill: vi.fn(),
  };
  return proc;
}

/** A proc that emits "error" (e.g. ENOENT) and never "close". */
function errProc(cmd: string): any {
  const listeners: Record<string, Array<(...a: any[]) => void>> = {};
  const proc: any = {
    stdin: { on: () => {}, write: () => {}, end: () => {} },
    on(ev: string, fn: (...a: any[]) => void) {
      (listeners[ev] ??= []).push(fn);
      if (ev === "error") {
        queueMicrotask(() => fn(new Error(`spawn ${cmd} ENOENT`)));
      }
      return proc;
    },
    kill: vi.fn(),
  };
  return proc;
}

function importFresh() {
  // Re-import so the module-level state (detected / lastProbeFailedAt /
  // copyTail) is fresh for each test. resetModules() clears the registry so
  // the dynamic import gets a brand-new module instance (the
  // child_process mock still applies).
  vi.resetModules();
  return import("./clipboard.ts");
}

function osc52Writes(): string[] {
  return (
    process.stdout.write as unknown as ReturnType<typeof vi.spyOn>
  ).mock.calls
    .map((c) => String(c[0]))
    .filter((s) => s.includes("\x1b]52;c;"));
}

/** The exact OSC 52 frame the module emits for `text`. */
function osc52Frame(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

const specialEnvKeys = [
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "MOSH_CONNECTION",
  "TERMUX_VERSION",
] as const;

let savedEnv: Record<string, string | undefined>;
let savedPlatform: PropertyDescriptor | undefined;
let savedIsTTY: PropertyDescriptor | undefined;

beforeEach(() => {
  spawned.length = 0;
  spawnBehavior = null;

  // Neutralize remote-session / special env vars so the suite also works
  // when run over SSH (otherwise isRemoteSession() would force the OSC 52
  // policy path into every test).
  savedEnv = {};
  for (const key of specialEnvKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  vi.spyOn(process.stdout, "write").mockImplementation(() => true);

  // Deterministic platform and TTY state. In CI stdout is piped, so the
  // real isTTY is falsy — every test needs an explicit, known value
  // (restored in afterEach).
  savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: "linux",
    configurable: true,
    writable: true,
  });
  savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", {
    value: true,
    configurable: true,
    writable: true,
  });

  // Deterministic Linux X11 candidate list: [xclip, xsel].
  process.env.WAYLAND_DISPLAY = "";
  process.env.DISPLAY = ":0";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  for (const key of specialEnvKeys) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedPlatform) {
    Object.defineProperty(process, "platform", savedPlatform);
  }
  if (savedIsTTY) {
    Object.defineProperty(process.stdout, "isTTY", savedIsTTY);
  } else {
    delete (process.stdout as any).isTTY;
  }
});

describe("clipboard non-blocking copy", () => {
  it("falls back to OSC 52 when xclip/xsel hang: exact probe order, both procs killed, payload delivered", async () => {
    vi.useFakeTimers();
    const procs: any[] = [];
    spawnBehavior = () => {
      const p = hangProc();
      procs.push(p);
      return p;
    };
    const { copyClipboardText } = await importFresh();

    const pending = copyClipboardText("hello world");

    // xclip probe times out at 1000 ms -> SIGKILL -> probe moves to xsel.
    await vi.advanceTimersByTimeAsync(1000);
    // xsel probe times out at 1000 ms -> SIGKILL -> probe exhausted,
    // OSC 52 carries the payload for this copy.
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0); // flush the tail microtasks

    expect(await pending).toBe(true);

    // Exact probe order AND count: no re-probes, no extra spawns.
    expect(spawned).toEqual([
      ["xclip", "-selection", "clipboard"],
      ["xsel", "--clipboard", "--input"],
    ]);
    // Both hanging procs were killed with SIGKILL.
    expect(procs).toHaveLength(2);
    for (const p of procs) {
      expect(p.kill).toHaveBeenCalledWith("SIGKILL");
    }
    // OSC 52 carried the exact base64 payload.
    expect(osc52Writes()).toEqual([osc52Frame("hello world")]);
  });

  it("caches a working backend: repeated copies reuse it, no OSC 52", async () => {
    vi.useFakeTimers();
    const { copyClipboardText } = await importFresh();
    // All spawns succeed (clean exit after stdin ends).
    spawnBehavior = () => okProc();

    expect(await copyClipboardText("first")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // First copy probed and cached xclip.
    expect(spawned).toEqual([["xclip", "-selection", "clipboard"]]);

    expect(await copyClipboardText("second")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // Second copy reuses the cached xclip (a cached proc backend runs the
    // tool per copy to deliver the payload) and never re-probes xsel.
    expect(spawned).toEqual([
      ["xclip", "-selection", "clipboard"],
      ["xclip", "-selection", "clipboard"],
    ]);
    // No OSC 52 needed once a real backend works.
    expect(osc52Writes()).toHaveLength(0);
  });

  it("remote (SSH) session: OSC 52 chosen by policy and cached", async () => {
    vi.useFakeTimers();
    process.env.SSH_CONNECTION = "1.2.3.4 5 6 7";
    const { copyClipboardText } = await importFresh();

    expect(await copyClipboardText("remote text")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // No local clipboard tools spawned — the host's clipboard is not the
    // target over SSH.
    expect(spawned).toHaveLength(0);
    expect(osc52Writes()).toEqual([osc52Frame("remote text")]);

    // Second copy: still zero spawns proves the OSC 52 backend was cached
    // by policy, not re-derived per copy.
    expect(await copyClipboardText("remote text 2")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(0);
    expect(osc52Writes()).toEqual([
      osc52Frame("remote text"),
      osc52Frame("remote text 2"),
    ]);
  });

  it("headless with zero local candidates: OSC 52 chosen by policy and cached", async () => {
    vi.useFakeTimers();
    delete process.env.DISPLAY; // no local tools at all
    const { copyClipboardText } = await importFresh();

    expect(await copyClipboardText("headless")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(0);
    expect(osc52Writes()).toEqual([osc52Frame("headless")]);

    expect(await copyClipboardText("headless 2")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // Still zero spawns: policy-cached OSC 52, same as the remote path.
    expect(spawned).toHaveLength(0);
    expect(osc52Writes()).toHaveLength(2);
  });

  it("failed probe is not cached: cooldown skips probing, re-probes after 15 s", async () => {
    vi.useFakeTimers();
    const { copyClipboardText } = await importFresh();

    // Copy 1: probes xclip (hangs, 1 s) then xsel (hangs, 1 s), falls back
    // to OSC 52 for this copy, and records the failed probe (t = 2000 ms).
    const p1 = copyClipboardText("one");
    await vi.advanceTimersByTimeAsync(1000); // xclip timeout
    await vi.advanceTimersByTimeAsync(1000); // xsel timeout
    await vi.advanceTimersByTimeAsync(0);
    expect(await p1).toBe(true);
    expect(spawned).toHaveLength(2);
    expect(osc52Writes()).toEqual([osc52Frame("one")]);

    // Copy 2 immediately (t = 2000 ms, inside the 15 s cooldown): no new
    // spawns, OSC 52 again.
    const p2 = copyClipboardText("two");
    await vi.advanceTimersByTimeAsync(0);
    expect(await p2).toBe(true);
    expect(spawned).toHaveLength(2);
    expect(osc52Writes()).toHaveLength(2);

    // After the cooldown expires, copy 3 probes local tools again.
    await vi.advanceTimersByTimeAsync(15_000); // t: 2000 -> 17000
    const p3 = copyClipboardText("three");
    await vi.advanceTimersByTimeAsync(1000); // xclip timeout (t = 18000)
    await vi.advanceTimersByTimeAsync(1000); // xsel timeout (t = 19000)
    await vi.advanceTimersByTimeAsync(0);
    expect(await p3).toBe(true);
    expect(spawned).toHaveLength(4);
    expect(osc52Writes()).toHaveLength(3);
  });

  it("cached backend death: re-detects and caches the working backend", async () => {
    vi.useFakeTimers();
    const { copyClipboardText } = await importFresh();
    const xclipProcs: any[] = [];
    const xselProcs: any[] = [];

    // Copy 1: xclip works -> cached.
    spawnBehavior = () => okProc();
    expect(await copyClipboardText("first")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toEqual([["xclip", "-selection", "clipboard"]]);

    // Display died: xclip hangs from now on, xsel still works.
    spawnBehavior = (cmd) => {
      if (cmd === "xclip") {
        const p = hangProc();
        xclipProcs.push(p);
        return p;
      }
      const p = okProc();
      xselProcs.push(p);
      return p;
    };

    // Copy 2: the cached xclip attempt times out (killed), the cache is
    // cleared, re-detection re-probes xclip (times out again) and xsel
    // succeeds and becomes the new cached backend.
    const p2 = copyClipboardText("second");
    await vi.advanceTimersByTimeAsync(1000); // cached xclip attempt times out
    await vi.advanceTimersByTimeAsync(1000); // re-probed xclip times out
    await vi.advanceTimersByTimeAsync(0);
    expect(await p2).toBe(true);
    expect(xclipProcs).toHaveLength(2);
    for (const p of xclipProcs) {
      expect(p.kill).toHaveBeenCalledWith("SIGKILL");
    }
    expect(xselProcs).toHaveLength(1);
    // xsel did the real work; OSC 52 was never needed.
    expect(osc52Writes()).toHaveLength(0);

    // Copy 3: cached xsel is used directly — no xclip re-probe, no OSC 52.
    expect(await copyClipboardText("third")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(xselProcs).toHaveLength(2);
    expect(xclipProcs).toHaveLength(2);
    expect(osc52Writes()).toHaveLength(0);
  });

  it("'error' (ENOENT) settles the probe without waiting for the timeout", async () => {
    vi.useFakeTimers();
    const { copyClipboardText } = await importFresh();
    // xclip is missing (emits "error", never "close"); xsel works.
    spawnBehavior = (cmd) => (cmd === "xclip" ? errProc("xclip") : okProc());

    // Copy 1 resolves WITHOUT waiting out the 1000 ms proc timeout: the
    // error handler settles the xclip probe, so xsel is probed right away.
    // No timers are advanced at all — a tail that waited for the timeout
    // would hang this test until the suite timeout.
    expect(await copyClipboardText("one")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toEqual([
      ["xclip", "-selection", "clipboard"],
      ["xsel", "--clipboard", "--input"],
    ]);

    // Copy 2: cached xsel, immediate, no OSC 52, no xclip re-probe.
    expect(await copyClipboardText("two")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(3);
    expect(spawned[2]).toEqual(["xsel", "--clipboard", "--input"]);
    expect(osc52Writes()).toHaveLength(0);
  });

  it("non-TTY stdout: copy fails and nothing is written", async () => {
    vi.useFakeTimers();
    delete process.env.DISPLAY; // headless -> OSC 52 would be the only path
    process.stdout.isTTY = false;
    const { copyClipboardText } = await importFresh();

    expect(await copyClipboardText("secret")).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(0);
    // No OSC 52 payload may leak into a piped stdout (e.g. CI logs).
    expect(osc52Writes()).toHaveLength(0);
  });

  it("drops oversized OSC 52 payloads (> 100 000 base64 chars)", async () => {
    vi.useFakeTimers();
    delete process.env.DISPLAY; // headless -> OSC 52 path
    const { copyClipboardText } = await importFresh();

    const text = "a".repeat(75_001); // 100_004 base64 chars > 100_000
    expect(Buffer.from(text, "utf8").toString("base64").length).toBe(100_004);

    expect(await copyClipboardText(text)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(0);
    expect(osc52Writes()).toHaveLength(0);
  });

  it("two copies during an in-flight probe serialize: one probe, both delivered", async () => {
    vi.useFakeTimers();
    const { copyClipboardText } = await importFresh();
    // Both local tools hang.
    spawnBehavior = () => hangProc();

    const pA = copyClipboardText("A");
    const pB = copyClipboardText("B"); // queues behind A's in-flight probe

    // One probe (xclip 1 s + xsel 1 s) covers both copies.
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);

    const [a, b] = await Promise.all([pA, pB]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    // Total spawns stay at 2: B waited on A's tail, then hit the
    // re-probe cooldown and emitted OSC 52 without re-probing.
    expect(spawned).toEqual([
      ["xclip", "-selection", "clipboard"],
      ["xsel", "--clipboard", "--input"],
    ]);
    expect(osc52Writes()).toEqual([osc52Frame("A"), osc52Frame("B")]);
  });

  it("Wayland session: wl-copy probed before X11 tools, winner cached", async () => {
    vi.useFakeTimers();
    process.env.WAYLAND_DISPLAY = "wayland-0";
    const { copyClipboardText } = await importFresh();
    // wl-copy is broken (ENOENT, never "close"); xclip works.
    const wlCopyProcs: any[] = [];
    spawnBehavior = (cmd) => {
      if (cmd === "wl-copy") {
        const p = errProc("wl-copy");
        wlCopyProcs.push(p);
        return p;
      }
      return okProc();
    };

    expect(await copyClipboardText("wayland text")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // Candidate order on a Wayland session: wl-copy first, xclip second.
    expect(spawned).toEqual([
      ["wl-copy"],
      ["xclip", "-selection", "clipboard"],
    ]);
    expect(wlCopyProcs).toHaveLength(1);

    // Copy 2: xclip is cached — no new wl-copy probe, no OSC 52.
    expect(await copyClipboardText("again")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toEqual([
      ["wl-copy"],
      ["xclip", "-selection", "clipboard"],
      ["xclip", "-selection", "clipboard"],
    ]);
    expect(osc52Writes()).toHaveLength(0);
  });

  it("empty text resolves true immediately", async () => {
    const { copyClipboardText } = await importFresh();

    expect(await copyClipboardText("")).toBe(true);
    expect(spawned).toHaveLength(0);
    expect(osc52Writes()).toHaveLength(0);
  });
});
