// Declarations for server-sse.mjs.

import type { ServerResponse } from "node:http";

/** One tracked SSE response and its pending-byte backpressure state. */
export interface SseConn {
  res: ServerResponse;
  pending: number;
  dropped: boolean;
}

export interface SseRegistry {
  add(res: ServerResponse): SseConn;
  send(conn: SseConn, text: string): void;
  remove(conn: SseConn): void;
  closeAll(): void;
  size(): number;
  conns: Set<SseConn>;
}

/** Create a bounded SSE backpressure registry. */
export function createSseRegistry(opts?: {
  maxBufferedBytes?: number;
}): SseRegistry;
