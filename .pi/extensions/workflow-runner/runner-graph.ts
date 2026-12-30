/** Pure directed-graph indexing and topological ordering for workflows. */

export interface Edge {
  from: string;
  to: string;
  kind: "normal" | "map";
  limit?: number;
  /** switch / if outputs only: the case label ("true"/"false" for an if). */
  label?: string;
}

/** Kahn topological sort; null when the graph has a cycle (defensive). */
export function topoOrder(
  nodeIds: string[],
  outgoing: Map<string, Edge[]>,
): string[] | null {
  const inDeg = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  for (const id of nodeIds)
    for (const e of outgoing.get(id) ?? [])
      inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  const queue = nodeIds.filter((id) => inDeg.get(id) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const e of outgoing.get(id) ?? []) {
      const d = (inDeg.get(e.to) ?? 0) - 1;
      inDeg.set(e.to, d);
      if (d === 0) queue.push(e.to);
    }
  }
  return order.length === nodeIds.length ? order : null;
}

export function buildIncoming(
  edges: Edge[],
  nodeIds: string[],
): Map<string, Edge[]> {
  const m = new Map<string, Edge[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) m.get(e.to)?.push(e);
  return m;
}
export function buildOutgoing(
  edges: Edge[],
  nodeIds: string[],
): Map<string, Edge[]> {
  const m = new Map<string, Edge[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) m.get(e.from)?.push(e);
  return m;
}
