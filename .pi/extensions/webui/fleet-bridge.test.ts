import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  utimesSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionTailers,
  type SessionTailerHandle,
} from "./fleet-bridge.mjs";
import { until as sharedUntil } from "../../../scripts/_lib/test-helpers.ts";

const tmpRoots: string[] = [];
let dir: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll a predicate until true or timeout.
 *  Used for POSITIVE async-state settles (an entry was delivered); the
 *  short fixed sleeps that remain are time-window assertions (outliving a
 *  poll pass / proving no duplicate) where a fixed beat is inherent. */
async function until(
  pred: () => boolean,
  timeoutMs = 2000,
  what = "condition",
): Promise<void> {
  return sharedUntil(what, pred, {
    timeoutMs,
    intervalMs: 25,
    timeoutMessage: (what) => `timed out waiting for ${what}`,
  });
}

function entry(id: string, extra: Record<string, unknown> = {}) {
  return { type: "message", id, ...extra };
}

function line(o: unknown): string {
  return JSON.stringify(o) + "\n";
}

describe("createSessionTailers", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lc-bridge-"));
    tmpRoots.push(dir);
  });

  afterEach(() => {
    while (tmpRoots.length > 0) {
      const p = tmpRoots.pop()!;
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("streams live appends exactly once; history from an existing file", async () => {
    const f = join(dir, "a.jsonl");
    writeFileSync(f, line(entry("e1")));
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      const { history, ready } = t.tail(11, f);
      expect(ready).toBe(true);
      expect(history).toEqual([entry("e1")]);
      appendFileSync(f, line(entry("e2", { message: { role: "assistant" } })));
      await until(() => got.length === 1, 2000, "live entry e2");
      expect(got).toEqual([entry("e2", { message: { role: "assistant" } })]);
      await sleep(120); // no duplicate on later poll passes (time window)
      expect(got.length).toBe(1);
    } finally {
      t.close();
    }
  });

  it("buffers a partial line until its newline arrives", async () => {
    const f = join(dir, "b.jsonl");
    writeFileSync(f, "");
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(12, f);
      appendFileSync(f, '{"type":"message","id":"p1","message":{"role":"u');
      await sleep(120);
      expect(got).toEqual([]);
      appendFileSync(f, 'ser","content":"hi"}}\n');
      await sleep(120);
      expect(got).toEqual([
        entry("p1", { message: { role: "user", content: "hi" } }),
      ]);
    } finally {
      t.close();
    }
  });

  it("bounds history to the last 200 entries and goes live from EOF", async () => {
    const f = join(dir, "c.jsonl");
    let raw = "";
    for (let i = 0; i < 250; i++) raw += line(entry(`h${i}`));
    writeFileSync(f, raw);
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      const { history, ready } = t.tail(13, f);
      expect(ready).toBe(true);
      expect(history.length).toBe(200);
      expect((history[0] as { id: string }).id).toBe("h50");
      expect((history[199] as { id: string }).id).toBe("h249");
      appendFileSync(f, line(entry("live1")));
      await sleep(120);
      expect(got).toEqual([entry("live1")]); // no re-emit of history
    } finally {
      t.close();
    }
  });

  it("custom historyLimit is honored", async () => {
    const f = join(dir, "c2.jsonl");
    let raw = "";
    for (let i = 0; i < 10; i++) raw += line(entry(`x${i}`));
    writeFileSync(f, raw);
    const t = createSessionTailers({ historyLimit: 3, pollMs: 25 });
    try {
      const { history, ready } = t.tail(13, f);
      expect(ready).toBe(true);
      expect(history.map((e) => (e as { id: string }).id)).toEqual([
        "x7",
        "x8",
        "x9",
      ]);
    } finally {
      t.close();
    }
  });

  it("waits for a missing file, emits its first contents live, then re-POST tail is ready", async () => {
    const f = join(dir, "d.jsonl"); // does not exist yet
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      const r = t.tail(14, f);
      expect(r.ready).toBe(false);
      expect(r.history).toEqual([]);
      await sleep(80);
      writeFileSync(f, line(entry("first")));
      await until(
        () => got.length === 1,
        2000,
        "first entry on file appearance",
      );
      expect(got).toEqual([entry("first")]); // appearance is live
      const r2 = t.tail(14, f);
      expect(r2.ready).toBe(true);
      expect(r2.history).toEqual([entry("first")]);
      // subsequent appends keep streaming
      appendFileSync(f, line(entry("second")));
      await until(() => got.length === 2, 2000, "second live entry");
      expect(got).toEqual([entry("first"), entry("second")]);
    } finally {
      t.close();
    }
  });

  it("re-key to an existing file is quiet; re-key to a missing file goes live on appearance", async () => {
    const fa = join(dir, "e-a.jsonl");
    const fb = join(dir, "e-b.jsonl");
    const fb2 = join(dir, "e-b2.jsonl");
    writeFileSync(fa, line(entry("a1")));
    writeFileSync(fb, line(entry("b1")) + line(entry("b2")));
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(15, fa);
      await sleep(80);
      t.sync([{ pid: 15, sessionFile: fb }]); // existing file → quiet
      await sleep(150);
      expect(got).toEqual([]); // no flood of b1/b2
      t.sync([{ pid: 15, sessionFile: fb2 }]); // missing → pending
      await sleep(80);
      writeFileSync(fb2, line(entry("c1")));
      await until(() => got.length === 1, 2000, "c1 entry");
      expect(got).toEqual([entry("c1")]);
    } finally {
      t.close();
    }
  });

  it("re-keys when the member reports a path it had none of", async () => {
    const f = join(dir, "f.jsonl");
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(16, null); // member has not reported a sessionFile yet
      await sleep(80);
      t.sync([{ pid: 16, sessionFile: f }]); // still missing → pending
      await sleep(80);
      writeFileSync(f, line(entry("m1")));
      await until(() => got.length === 1, 2000, "m1 entry");
      expect(got).toEqual([entry("m1")]);
    } finally {
      t.close();
    }
  });

  it("drops the tailer when the member leaves the fleet", async () => {
    const f = join(dir, "g.jsonl");
    writeFileSync(f, "");
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(17, f);
      t.sync([{ pid: 17, sessionFile: f }]);
      t.sync([]); // member gone
      expect(t.tailedPids()).toEqual([]);
      appendFileSync(f, line(entry("gone")));
      await sleep(120);
      expect(got).toEqual([]);
    } finally {
      t.close();
    }
  });

  it("re-reads the bounded tail window when the file is truncated/rewritten in place", async () => {
    const f = join(dir, "h.jsonl");
    writeFileSync(f, line(entry("old1")) + line(entry("old2")));
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(18, f);
      await sleep(80);
      writeFileSync(f, line(entry("new1"))); // shrink
      await until(() => got.length === 1, 2000, "new1 entry");
      expect(got).toEqual([entry("new1")]);
    } finally {
      t.close();
    }
  });

  it("on shrink, re-reads only the bounded tail window (never the whole file)", async () => {
    const f = join(dir, "large-shrink.jsonl");
    // Fixed-width ids keep every line exactly L bytes so the window
    // arithmetic below is deterministic.
    const payload = "x".repeat(978);
    const l = (id: string) => line(entry(id, { payload }));
    const L = l("c0000").length;
    expect(l("o6399").length).toBe(L); // id width is constant
    const WINDOW = 512 * 1024; // default tailBytes
    const M = Math.ceil(WINDOW / L) + 88; // shrunk file: > window, by 88 lines
    const N = M + 40; // original file: larger still (tailer offsets to EOF)
    let raw = "";
    for (let i = 0; i < N; i++) raw += l(`o${String(i).padStart(4, "0")}`);
    writeFileSync(f, raw);
    expect(raw.length).toBe(N * L);
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(26, f);
      await sleep(80);
      expect(got).toEqual([]); // init is history, not live
      // Rewrite in place to a SHORTER file that is still LARGER than the
      // 512 KB bounded-read window, with a fresh (compacted) entry set.
      let shrunk = "";
      for (let i = 0; i < M; i++) shrunk += l(`c${String(i).padStart(4, "0")}`);
      writeFileSync(f, shrunk);
      expect(shrunk.length).toBe(M * L);
      expect(M * L).toBeGreaterThan(WINDOW);
      // Exactly the bounded tail window is re-emitted: a strict suffix of
      // the compacted entries, consecutive, ending at the last entry — the
      // whole file was NOT read/re-emitted.
      const expectedCount = Math.floor(WINDOW / L);
      await until(
        () => got.length === expectedCount,
        2000,
        "bounded window re-emit",
      );
      const firstIdx = M - expectedCount; // = 88: window misses the head
      const ids = got.map((e) => (e as { id: string }).id);
      expect(ids).toEqual(
        Array.from(
          { length: expectedCount },
          (_, i) => `c${String(firstIdx + i).padStart(4, "0")}`,
        ),
      );
      // History is refreshed to the bounded window's last historyLimit (200)
      const r = t.tail(26, f);
      expect(r.ready).toBe(true);
      expect(r.history.map((e) => (e as { id: string }).id)).toEqual(
        Array.from(
          { length: 200 },
          (_, i) => `c${String(M - 200 + i).padStart(4, "0")}`,
        ),
      );
      // Live tailing resumes from EOF after the shrink: only the new entry
      appendFileSync(f, l("new9999"));
      await until(
        () => got.length === expectedCount + 1,
        2000,
        "new9999 entry",
      );
      expect(got.length).toBe(expectedCount + 1);
      expect(got[expectedCount]).toEqual(entry("new9999", { payload }));
    } finally {
      t.close();
    }
  });

  it("survives malformed lines and non-object entries", async () => {
    const f = join(dir, "i.jsonl");
    writeFileSync(f, "");
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(19, f);
      appendFileSync(f, "not json at all\n");
      appendFileSync(f, '"just a string"\n');
      appendFileSync(f, line(entry("ok1")));
      await until(() => got.length === 1, 2000, "ok1 entry");
      expect(got).toEqual([entry("ok1")]);
    } finally {
      t.close();
    }
  });

  it("close() stops all tailers", async () => {
    const f = join(dir, "j.jsonl");
    writeFileSync(f, "");
    const got: unknown[] = [];
    const t: SessionTailerHandle = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    t.tail(20, f);
    t.close();
    appendFileSync(f, line(entry("after-close")));
    await sleep(120);
    expect(got).toEqual([]);
  });

  it("untail(pid) stops a single tailer", async () => {
    const fa = join(dir, "k-a.jsonl");
    const fb = join(dir, "k-b.jsonl");
    writeFileSync(fa, "");
    writeFileSync(fb, "");
    const got: Array<{ pid: number }> = [];
    const t = createSessionTailers({
      onEntry: (pid) => got.push({ pid }),
      pollMs: 25,
    });
    try {
      t.tail(21, fa);
      t.tail(22, fb);
      t.untail(21);
      expect(t.tailedPids()).toEqual([22]);
      appendFileSync(fa, line(entry("x")));
      appendFileSync(fb, line(entry("y")));
      await until(() => got.length === 1, 2000, "untail survivor entry");
      expect(got).toEqual([{ pid: 22 }]);
    } finally {
      t.close();
    }
  });

  it("bounds history to the last historyLimit entries of the tail window on a large file, and tails live after init", async () => {
    const f = join(dir, "large-a.jsonl");
    const N = 300;
    let raw = "";
    for (let i = 0; i < N; i++)
      raw += line(entry(`e${i}`, { payload: "x".repeat(180) }));
    writeFileSync(f, raw);
    expect(raw.length).toBeGreaterThan(60 * 1024); // multi-window-sized file
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      historyLimit: 10,
      tailBytes: 1024,
      pollMs: 50,
    });
    try {
      const { history, ready } = t.tail(23, f);
      expect(ready).toBe(true);
      expect(history.length).toBe(10);
      // exactly the LAST 10 entries written
      expect(history.map((e) => (e as { id: string }).id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `e${N - 10 + i}`),
      );
      // entries far outside the tail window are NOT in history
      expect(history.map((e) => (e as { id: string }).id)).not.toContain("e0");
      // live tailing after bounded init: only the new entry is emitted,
      // no re-emission of the window entries
      appendFileSync(f, line(entry("e300", { payload: "x".repeat(180) })));
      await until(() => got.length === 1, 2000, "e300 entry");
      expect(got).toEqual([entry("e300", { payload: "x".repeat(180) })]);
    } finally {
      t.close();
    }
  });

  it("resolves pending against a pre-existing large file with only in-window entries", async () => {
    const f = join(dir, "large-b.jsonl"); // does not exist yet
    const N = 300;
    const linesStr: string[] = [];
    for (let i = 0; i < N; i++)
      linesStr.push(line(entry(`p${i}`, { payload: "y".repeat(180) })));
    const raw = linesStr.join("");
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      historyLimit: 10,
      tailBytes: 2048,
      pollMs: 50,
    });
    try {
      const r = t.tail(24, f);
      expect(r.ready).toBe(false);
      writeFileSync(f, raw); // file appears ALREADY large (> tail window)
      await until(() => got.length > 0, 2000, "in-window entries");
      const ids = got.map((e) => (e as { id: string }).id);
      expect(ids.length).toBeGreaterThan(0);
      // the emitted entries are a strict suffix of the file's entries:
      // consecutive, ending at the last entry, and NOT starting at entry #0
      const firstIdx = Number.parseInt(ids[0]!.slice(1), 10);
      expect(firstIdx).toBeGreaterThan(100); // window is far smaller than the file
      expect(ids).toEqual(
        Array.from({ length: N - firstIdx }, (_, i) => `p${firstIdx + i}`),
      );
      // history is the last historyLimit entries
      const r2 = t.tail(24, f);
      expect(r2.ready).toBe(true);
      expect(r2.history.map((e) => (e as { id: string }).id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `p${N - 10 + i}`),
      );
    } finally {
      t.close();
    }
  });

  it("caps the per-poll append read at 1 MB (S7)", () => {
    // Deterministic (fake timers, no sleeps): the poll interval is driven
    // by advanceTimersByTime, so EXACTLY one pollOnce runs per advance —
    // no watch-event races, no sleep margins. The real fs.watch may still
    // queue an event, but this body is fully synchronous (no event-loop
    // turn between the append and the advances), and by the time a
    // watch-triggered poll could run the offset is at EOF (st.size ===
    // t.offset → no-op) or the tailer is closed.
    const f = join(dir, "big-append.jsonl");
    // Start with a small file so the tailer establishes its offset.
    writeFileSync(f, line(entry("init")));
    const CAP = 1024 * 1024; // MAX_APPEND_READ in fleet-bridge.mjs (1 MB)
    // A JSONL line of EXACTLY `total` bytes (incl. trailing \n). Its \n
    // sits at byte `total`, so the first capped read of exactly CAP bytes
    // completes L1 and nothing more: "L1 and only L1 after tick 1" proves
    // the read consumed >= CAP bytes and < 5 MB (the next \n).
    const capLine = (id: string, total: number): string => {
      const overhead = line(entry(id, { payload: "" })).length;
      return line(entry(id, { payload: "a".repeat(total - overhead) }));
    };
    const l1 = capLine("L1", CAP); // first line ends exactly at byte CAP
    const l2 = capLine("L2", 5_000_000 - CAP); // second line ends at 5 MB
    const marker = line(entry("MARKER-X"));
    const got: unknown[] = [];
    vi.useFakeTimers();
    let t: SessionTailerHandle;
    try {
      t = createSessionTailers({
        onEntry: (_pid, e) => got.push(e),
        pollMs: 300,
      });
      const { ready } = t.tail(27, f);
      expect(ready).toBe(true);
      // 5 MB + marker beyond the established offset: draining it needs
      // >= 5 capped reads of 1 MB.
      appendFileSync(f, l1 + l2 + marker);
      // Tick 1: the delivered line length is exactly the cap; the tail
      // marker is NOT yet delivered.
      vi.advanceTimersByTime(300);
      expect(got.map((e) => (e as { id: string }).id)).toEqual(["L1"]);
      // Ticks 2-4: total read 4*CAP = 4 MB < 5 MB — still only L1 (this
      // fails if the cap were absent or > 1.25 MB, which would have
      // drained the marker by tick 4).
      vi.advanceTimersByTime(900);
      expect(got.map((e) => (e as { id: string }).id)).toEqual(["L1"]);
      // Tick 5: the remainder is delivered and the marker arrives intact.
      vi.advanceTimersByTime(300);
      expect(got.map((e) => (e as { id: string }).id)).toEqual([
        "L1",
        "L2",
        "MARKER-X",
      ]);
      expect(got.length).toBe(3); // exactly one entry per line, once each
    } finally {
      t!.close();
      vi.useRealTimers();
    }
  });

  it("detects a same-size in-place rewrite via ino/mtime (S8)", async () => {
    const f = join(dir, "same-size.jsonl");
    // Build two lines of fixed, known byte length.
    const make = (id: string, pad: string) =>
      JSON.stringify({ type: "message", id, pad }) + "\n";
    const origLine1 = make("old1", "a".repeat(50));
    const origLine2 = make("old2", "b".repeat(50));
    writeFileSync(f, origLine1 + origLine2);
    const originalSize = statSync(f).size;
    expect(origLine1.length).toBe(origLine2.length);

    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      const { ready } = t.tail(28, f);
      expect(ready).toBe(true);
      // Let the tailer establish its baseline (ino + mtime + offset).
      await sleep(80);
      // Rewrite the SAME path at EXACTLY the same byte length: new content
      // with a unique marker. Same total byte length → size check alone
      // cannot detect the rewrite; ino/mtime must catch it.
      const newLine1 = make("new1", "c".repeat(50));
      const newLine2 = make("S8-MARKER", "d".repeat(45)); // 9-char id → 5 fewer pad chars → same line length
      const replacement = newLine1 + newLine2;
      expect(replacement.length).toBe(originalSize);
      writeFileSync(f, replacement);
      // Bump mtime to ensure sameSizeMtimeChanged fires (ino may or may not
      // change depending on the fs; mtime bump guarantees detection).
      const now = new Date(Date.now() + 1000);
      utimesSync(f, now, now);
      await until(
        () => got.some((e) => (e as { id: string }).id === "S8-MARKER"),
        2000,
        "S8-MARKER entry",
      );
      // The marker must be observed (windowed re-read happened).
      const ids = got.map((e) => (e as { id: string }).id);
      expect(ids).toContain("S8-MARKER");
    } finally {
      t.close();
    }
  });

  it("behaves identically to the old full read when the file fits within the tail window", async () => {
    const f = join(dir, "small-a.jsonl");
    const N = 100;
    let raw = "";
    for (let i = 0; i < N; i++) raw += line(entry(`s${i}`)); // small lines, fits in the window
    writeFileSync(f, raw);
    expect(raw.length).toBeLessThan(16 * 1024);
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      historyLimit: 10,
      tailBytes: 1024,
      pollMs: 50,
    });
    try {
      const { history, ready } = t.tail(25, f);
      expect(ready).toBe(true);
      // whole file is visible, history up to historyLimit
      expect(history.map((e) => (e as { id: string }).id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `s${N - 10 + i}`),
      );
      // live tailing continues from EOF
      appendFileSync(f, line(entry("s100")));
      await until(() => got.length === 1, 2000, "s100 entry");
      expect(got).toEqual([entry("s100")]);
    } finally {
      t.close();
    }
  });
});

describe("createSessionTailers — bounded partial records", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lc-bridge-cap-"));
    tmpRoots.push(dir);
  });
  afterEach(() => {
    while (tmpRoots.length > 0) {
      const p = tmpRoots.pop()!;
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("drops an oversized partial record and resynchronizes at its newline", async () => {
    const f = join(dir, "cap.jsonl");
    writeFileSync(f, line(entry("init")));
    const got: unknown[] = [];
    // The runtime option is intentionally injectable for this regression;
    // the public declaration remains unchanged for compatibility.
    const t = createSessionTailers({
      onEntry: (_pid: any, e: any) => got.push(e),
      pollMs: 25,
      maxEntryBytes: 1024,
    } as any);
    try {
      t.tail(90, f);
      appendFileSync(
        f,
        line(entry("too-big", { payload: "x".repeat(4096) })) +
          line(entry("after-cap")),
      );
      await until(
        () => got.some((e) => (e as { id: string }).id === "after-cap"),
        2000,
        "post-overflow entry",
      );
      expect(got.map((e) => (e as { id: string }).id)).toEqual(["after-cap"]);
    } finally {
      t.close();
    }
  });
});

describe("createSessionTailers — instance token (recycled-pid defense)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lc-bridge-tok-"));
    tmpRoots.push(dir);
  });
  afterEach(() => {
    while (tmpRoots.length > 0) {
      const p = tmpRoots.pop()!;
      rmSync(p, { recursive: true, force: true });
    }
  });

  it("sync STOPs a tailer whose member re-registered under a DIFFERENT token (never retargets); a re-POST at the new token re-arms", async () => {
    const f1 = join(dir, "old.jsonl");
    const f2 = join(dir, "new.jsonl");
    writeFileSync(f1, line(entry("old")));
    writeFileSync(f2, line(entry("new")));
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      // Start with the member's token from the fleet snapshot.
      const { history, ready } = t.tail(11, f1, "tok-A");
      expect(ready).toBe(true);
      expect(history).toEqual([entry("old")]);
      // Same token on the next sync pass → still tailed.
      t.sync([{ pid: 11, sessionFile: f1, token: "tok-A" }]);
      expect(t.tailedPids()).toEqual([11]);
      // Recycled pid: a DIFFERENT token at the same pid, with a different
      // session file. The tailer must be STOPPED, not re-keyed onto f2.
      t.sync([{ pid: 11, sessionFile: f2, token: "tok-B" }]);
      expect(t.tailedPids()).toEqual([]);
      // …and it must not be streaming the new process's file: a live append
      // to f2 is NOT delivered while stopped.
      appendFileSync(f2, line(entry("live2")));
      await sleep(120);
      expect(got).toEqual([]);
      // A re-POST tail (the pane's browser reconnects) re-arms a FRESH
      // tailer for the new instance at the new token, on f2.
      const re = t.tail(11, f2, "tok-B");
      expect(re.ready).toBe(true);
      expect(re.history).toEqual([entry("new"), entry("live2")]);
      expect(t.tailedPids()).toEqual([11]);
    } finally {
      t.close();
    }
  });

  it("re-POST tail at a DIFFERENT token starts a fresh tailer (never keeps streaming the old instance's file)", async () => {
    const f1 = join(dir, "a.jsonl");
    const f2 = join(dir, "b.jsonl");
    writeFileSync(f1, line(entry("old")));
    writeFileSync(f2, line(entry("new")));
    const got: unknown[] = [];
    const t = createSessionTailers({
      onEntry: (_pid, e) => got.push(e),
      pollMs: 25,
    });
    try {
      t.tail(11, f1, "tok-A");
      // Same token, different file → normal re-key (TUI /new behavior).
      t.tail(11, f2, "tok-A");
      appendFileSync(f2, line(entry("own2")));
      await until(() => got.length === 1, 2000, "own2 entry");
      expect(got.map((e) => (e as { id: string }).id)).toEqual(["own2"]);
      got.length = 0;
      // Different token → the old tailer is stopped; a fresh one starts on
      // f2. The old file (f1) must stop streaming.
      t.tail(11, f2, "tok-B");
      appendFileSync(f1, line(entry("old-live")));
      appendFileSync(f2, line(entry("new-live")));
      await until(() => got.length === 1, 2000, "new-live entry");
      expect(got.map((e) => (e as { id: string }).id)).toEqual(["new-live"]);
      expect(t.tailedPids()).toEqual([11]);
    } finally {
      t.close();
    }
  });

  it("legacy token-less tailers are unchanged (null === null re-keys); a token APPEARING on the member stops them", async () => {
    const f1 = join(dir, "a.jsonl");
    const f2 = join(dir, "b.jsonl");
    writeFileSync(f1, line(entry("old")));
    writeFileSync(f2, line(entry("new")));
    const t = createSessionTailers({ pollMs: 25 });
    try {
      // Legacy: no token anywhere → re-key keeps working exactly as before.
      t.tail(11, f1);
      t.sync([{ pid: 11, sessionFile: f2 }]);
      expect(t.tailedPids()).toEqual([11]);
      // A token APPEARING on the member entry (e.g. the legacy process
      // upgraded and re-registered, or a foreign process at the pid) does
      // not match the token-less tailer (null ≠ "tok") → stop.
      t.sync([{ pid: 11, sessionFile: f2, token: "tok" }]);
      expect(t.tailedPids()).toEqual([]);
    } finally {
      t.close();
    }
  });
});
