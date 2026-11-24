// Deterministic JSON serialization shared by the loop-detection step
// signatures (tool-call identity, via loop-signature.ts). The subagent
// child-event parser's whole-message dedupe signatures originally used
// this too, but hash the message's raw JSON instead (the wire bytes are
// already stable — see runner-events.js' getMessageSignature).
//
// Stateless, no pi runtime imports: unit-testable and cheap under jiti.
// _shared/ has no index.ts, so the launcher's extension auto-discovery
// skips it — it is a library imported by the real extensions.

/**
 * Serialize a JSON-like value with stable (key-order-independent) output.
 *
 * Deterministic key order via codepoint comparison. (NOT localeCompare:
 * this runs on every message_end/turn_end event for potentially huge
 * messages, and localeCompare is orders of magnitude slower than `<` for
 * the ASCII keys involved — the order only needs to be stable, not
 * locale-aware.)
 *
 * Behavior-identical to the former local copy in runner-events.js —
 * including the `JSON.stringify` quirk for undefined values.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  );
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${stableStringify(entryValue)}`,
    )
    .join(",")}}`;
}
