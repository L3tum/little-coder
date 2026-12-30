/** Defensive value conversion and own-property helpers for the runner. */

export type NodeValue = string | string[];

export function safeString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

export function errMessage(err: unknown): string {
  try {
    if (err instanceof Error) return err.message;
  } catch {
    // Fall through to guarded conversion for hostile thrown values.
  }
  try {
    const message = (err as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {
    // A hostile getter must not escape the never-rejects boundary.
  }
  return safeString(err, "unknown error");
}

export function hasOwn(dictionary: unknown, key: string): boolean {
  if (dictionary === null || dictionary === undefined) return false;
  try {
    return Object.prototype.hasOwnProperty.call(dictionary, key);
  } catch {
    return false;
  }
}

export function ownValue(dictionary: unknown, key: string): unknown {
  if (!hasOwn(dictionary, key)) return undefined;
  try {
    return (dictionary as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function readProperty(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function joinNodeValue(value: NodeValue): string {
  try {
    if (!Array.isArray(value)) return safeString(value);
    const joined = Array.prototype.map.call(value, (item: unknown) =>
      item === null || item === undefined ? "" : safeString(item),
    );
    return Array.prototype.join.call(joined, "\n");
  } catch {
    return "";
  }
}

export function prunedHas(
  pruned: string[] | Set<string> | null | undefined,
  ref: string,
): boolean {
  if (pruned === null || pruned === undefined) return false;
  try {
    if (Array.isArray(pruned))
      return Array.prototype.includes.call(pruned, ref);
  } catch {
    // Fall through to the Set intrinsic for hostile array proxies.
  }
  try {
    return Set.prototype.has.call(pruned, ref);
  } catch {
    return false;
  }
}

/** Render a node's string | string[] output for the result file / display. */
export function renderValue(v: NodeValue): string {
  return joinNodeValue(v);
}
