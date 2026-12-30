// Declarations for the static dashboard file leaf.

import type { IncomingMessage, ServerResponse } from "node:http";

/** Create the allow-listed static handler with strong ETag revalidation. */
export function createStaticHandler(
  staticDir: string,
): (res: ServerResponse, req: IncomingMessage, pathname: string) => void;
