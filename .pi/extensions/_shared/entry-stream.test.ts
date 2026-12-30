import { describe, expect, it } from "vitest";
import { createByteTail } from "./entry-stream.mjs";

describe("createByteTail streaming", () => {
  it("does not repeatedly concatenate a large unterminated record", () => {
    const record = JSON.stringify({
      id: "large",
      payload: "x".repeat(256 * 1024),
    });
    const chunkSize = 64;
    const chunkCount = Math.ceil(record.length / chunkSize);
    const tail = createByteTail();
    const originalConcat = Buffer.concat;
    let copiedBytes = 0;

    // Count the bytes copied by the old Buffer.concat([partial, chunk]) loop.
    // This is a deterministic complexity regression check, rather than a
    // timing assertion that varies with the test machine.
    Buffer.concat = ((chunks, totalLength) => {
      for (const chunk of chunks) copiedBytes += chunk.length;
      return originalConcat(chunks, totalLength);
    }) as typeof Buffer.concat;
    const entries: Array<Record<string, unknown>> = [];
    try {
      for (let i = 0; i < chunkCount; i++) {
        entries.push(
          ...tail.feed(
            Buffer.from(record.slice(i * chunkSize, (i + 1) * chunkSize)),
          ),
        );
      }
    } finally {
      Buffer.concat = originalConcat;
    }

    expect(entries).toEqual([]);
    expect(copiedBytes).toBeLessThan(record.length * 2);
    expect(tail.state.buffer.toString("utf-8")).toBe(record);
    expect(tail.feed(Buffer.from("\n"))).toEqual([JSON.parse(record)]);
  });

  it("caps partial and complete records without losing the next line", () => {
    const good = JSON.stringify({ id: "good" });
    const oversized = JSON.stringify({
      id: "oversized",
      payload: "x".repeat(80),
    });
    const maxBytes = Buffer.byteLength(good);
    const tail = createByteTail({ maxBytes, maxAppendRead: 4 });

    expect(tail.feed(Buffer.from(oversized.slice(0, 11)))).toEqual([]);
    expect(tail.state.buffer.length).toBeLessThanOrEqual(maxBytes);
    expect(tail.feed(Buffer.from(`${oversized.slice(11)}\n${good}\n`))).toEqual(
      [{ id: "good" }],
    );

    // A complete oversized line is dropped too, while an exactly-capped line
    // remains valid and is emitted.
    const complete = createByteTail({ maxBytes });
    expect(complete.feed(Buffer.from(`${oversized}\n${good}\n`))).toEqual([
      { id: "good" },
    ]);
    const exact = createByteTail({ maxBytes });
    expect(exact.feed(Buffer.from(`${good}\n`))).toEqual([{ id: "good" }]);
  });

  it("preserves UTF-8 sequences split across chunks", () => {
    const value = { id: "utf8", text: "hello 🌍" };
    const raw = Buffer.from(`${JSON.stringify(value)}\n`);
    const tail = createByteTail();
    const entries: Array<Record<string, unknown>> = [];
    for (const byte of raw) entries.push(...tail.feed(Buffer.from([byte])));
    expect(entries).toEqual([value]);
  });
});
