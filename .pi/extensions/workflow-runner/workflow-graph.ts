/**
 * Pure, TUI-only workflow graph layout and rendering.
 *
 * The browser editor owns draggable positions in its view state.  The TUI
 * deliberately does not share that mutable canvas: positions are derived
 * from the document on every render and are never written back to the
 * workflow JSON.  Layout is columnar (longest-path depth), with a final
 * deterministic column for nodes stranded by cycles.  Disconnected nodes
 * are roots and therefore remain in the layout just like connected nodes.
 *
 * This module has no editor-component or filesystem dependencies.  The
 * renderer is a small character canvas so it can be used by the TUI without
 * loading the browser's DOM/SVG graph implementation.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { WfEdge, WorkflowDoc } from "./workflow-editor-model.js";

export interface GraphPosition {
  /** Logical column (left-to-right DAG depth). */
  x: number;
  /** Logical row within that column. */
  y: number;
}

export interface GraphNodeLayout extends GraphPosition {
  id: string;
  type: string;
  column: number;
  row: number;
}

export interface GraphEdgeLayout {
  /** Index in the workflow document's edges array. */
  index: number;
  from: string;
  to: string;
  label: string;
  kind: string;
  source: GraphNodeLayout | null;
  target: GraphNodeLayout | null;
}

export interface GraphColumn {
  depth: number;
  nodes: string[];
}

export interface GraphLayout {
  /** One entry for every node key, in document insertion order. */
  nodes: GraphNodeLayout[];
  /** One entry for every edge, including edges with unknown endpoints. */
  edges: GraphEdgeLayout[];
  /** Deterministic columns; the union of column.nodes is every node id. */
  columns: GraphColumn[];
  /** Logical positions, useful to pure layout consumers and tests. */
  positions: Record<string, GraphPosition>;
}

export interface GraphSelection {
  kind: "workflow" | "node" | "edge";
  id?: string;
  idx?: number;
}

export interface GraphPalette {
  accent?: (s: string) => string;
  bold?: (s: string) => string;
  muted?: (s: string) => string;
  dim?: (s: string) => string;
}

export interface GraphRenderOptions {
  selectedNode?: string | null;
  selectedEdge?: number | null;
  /** A ListEntry-shaped selection can be supplied instead of the two
   *  explicit fields above. */
  selection?: GraphSelection | null;
  /** Alias for selection, convenient for callers holding a ListEntry. */
  selected?: GraphSelection | null;
  palette?: GraphPalette;
}

// Keep this sanitizer in the pure graph module as well as in the render
// layer.  In particular, graph.ts can be unit-tested without importing the
// component/render cycle, and no def-derived string can bypass it.
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-9;?<>]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])?/g;
const C0_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Strip terminal controls from a def-derived graph string. */
export function sanitizeGraphText(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, "").replace(C0_ALL_RE, "");
}

function safeString(value: unknown): string {
  try {
    return String(value ?? "");
  } catch {
    return "";
  }
}

function displayString(value: unknown): string {
  return sanitizeGraphText(safeString(value));
}

function compareIds(a: string, b: string): number {
  // Keep the browser editor's comparator exactly: code-unit ordering and
  // localeCompare differ for case and numeric-looking ids.
  return a.localeCompare(b);
}

function emptyLayout(): GraphLayout {
  return {
    nodes: [],
    edges: [],
    columns: [],
    positions: Object.create(null) as Record<string, GraphPosition>,
  };
}

/**
 * Compute a deterministic logical DAG layout without mutating `doc`.
 *
 * Kahn's algorithm assigns longest-path depths to acyclic nodes.  Nodes
 * left over after the queue is exhausted (a cycle, or nodes downstream of
 * one) are placed in one additional column.  They are sorted lexically,
 * rather than being dropped or causing an infinite loop.  Unknown edge
 * endpoints are retained in `edges` but ignored for depth calculation.
 */
export function layoutWorkflowGraph(doc: WorkflowDoc): GraphLayout {
  if (!doc || typeof doc !== "object") return emptyLayout();
  const rawNodes: Record<string, unknown> =
    doc.nodes && typeof doc.nodes === "object"
      ? (doc.nodes as Record<string, unknown>)
      : {};

  let ids: string[];
  try {
    ids = Object.keys(rawNodes);
  } catch {
    return emptyLayout();
  }
  const known = new Set(ids);
  const preds = new Map<string, string[]>(
    ids.map((id) => [id, []] as [string, string[]]),
  );
  const succs = new Map<string, string[]>(
    ids.map((id) => [id, []] as [string, string[]]),
  );
  const rawEdges = Array.isArray(doc.edges) ? doc.edges : [];
  const edgeInputs: Array<{
    from: string;
    to: string;
    label: string;
    kind: string;
  }> = [];

  for (let i = 0; i < rawEdges.length; i++) {
    const raw = rawEdges[i] as WfEdge | null | undefined;
    const edge: {
      from: string;
      to: string;
      label: string;
      kind: string;
    } = {
      from: raw && typeof raw === "object" ? safeString(raw.from) : "",
      to: raw && typeof raw === "object" ? safeString(raw.to) : "",
      label:
        raw && typeof raw === "object" && raw.label !== undefined
          ? safeString(raw.label)
          : "",
      kind:
        raw && typeof raw === "object" && raw.kind !== undefined
          ? safeString(raw.kind)
          : "normal",
    };
    edgeInputs.push(edge);
    // Self edges and duplicate edges are intentionally retained.  They make
    // a cycle/stagnant Kahn queue, which is handled by the stranded column.
    if (known.has(edge.from) && known.has(edge.to)) {
      preds.get(edge.to)?.push(edge.from);
      succs.get(edge.from)?.push(edge.to);
    }
  }

  const indegree = new Map<string, number>(
    ids.map((id) => [id, preds.get(id)?.length ?? 0] as [string, number]),
  );
  const depth = new Map<string, number>();
  const queue = ids.filter((id) => indegree.get(id) === 0);
  const queued = new Set(queue);
  for (const id of queue) depth.set(id, 0);
  const topo: string[] = [];
  const topoSet = new Set<string>();

  // Use an index instead of shift(): layout remains linear even for large
  // disconnected documents.
  for (let qi = 0; qi < queue.length; qi++) {
    const id = queue[qi];
    if (topoSet.has(id)) continue;
    topoSet.add(id);
    topo.push(id);
    const d = depth.get(id) ?? 0;
    for (const next of succs.get(id) ?? []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, d + 1));
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0 && !queued.has(next)) {
        queued.add(next);
        queue.push(next);
      }
    }
  }

  // The web editor derives this from every relaxed depth, including the
  // unprocessed frontier next to a cycle.  Only `topoSet` nodes below get
  // DAG columns; the remaining nodes still share this deterministic column.
  let maxDepth = -1;
  for (const d of depth.values()) maxDepth = Math.max(maxDepth, d);
  const strandedDepth = maxDepth + 1;
  const topoPos = new Map(topo.map((id, i) => [id, i] as [string, number]));
  const byDepth = new Map<number, string[]>();
  for (const id of ids) {
    // A tentative depth can exist for a node downstream of a cycle even
    // though Kahn never processed it.  Only processed nodes belong to the
    // DAG columns; every other node uses the stranded column.
    const d = topoSet.has(id) ? (depth.get(id) as number) : strandedDepth;
    const column = byDepth.get(d) ?? [];
    column.push(id);
    byDepth.set(d, column);
  }

  const columns: GraphColumn[] = [...byDepth.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([d, columnIds]) => {
      columnIds.sort((a, b) => {
        const ap = topoPos.has(a)
          ? (topoPos.get(a) as number)
          : Number.MAX_SAFE_INTEGER;
        const bp = topoPos.has(b)
          ? (topoPos.get(b) as number)
          : Number.MAX_SAFE_INTEGER;
        return ap - bp || compareIds(a, b);
      });
      return { depth: d, nodes: columnIds };
    });

  const columnById = new Map<string, number>();
  const rowById = new Map<string, number>();
  for (const column of columns) {
    column.nodes.forEach((id, row) => {
      columnById.set(id, column.depth);
      rowById.set(id, row);
    });
  }

  // A null-prototype dictionary is important here: assigning an own
  // `__proto__` node id to `{}` would otherwise change its prototype instead
  // of creating a position entry.
  const positions = Object.create(null) as Record<string, GraphPosition>;
  for (const id of ids) {
    positions[id] = {
      x: columnById.get(id) ?? 0,
      y: rowById.get(id) ?? 0,
    };
  }
  const nodes: GraphNodeLayout[] = ids.map((id) => {
    const raw = rawNodes[id] as { type?: unknown } | null | undefined;
    const column = columnById.get(id) ?? 0;
    const row = rowById.get(id) ?? 0;
    return {
      id,
      type:
        raw && typeof raw === "object" && raw.type !== undefined
          ? safeString(raw.type)
          : "?",
      column,
      row,
      x: column,
      y: row,
    };
  });
  const byId = new Map(
    nodes.map((node) => [node.id, node] as [string, GraphNodeLayout]),
  );
  const edges: GraphEdgeLayout[] = edgeInputs.map((edge, index) => ({
    ...edge,
    index,
    source: byId.get(edge.from) ?? null,
    target: byId.get(edge.to) ?? null,
  }));

  return { nodes, edges, columns, positions };
}

/** Browser-compatible column helper.  The returned array has non-enumerable
 *  detail properties as well, so callers can use either the browser shape or
 *  the richer GraphLayout shape without serializing view positions into a
 *  workflow document. */
export type GraphLayoutColumns = GraphColumn[] &
  Pick<GraphLayout, "nodes" | "edges" | "columns" | "positions">;

export function layoutGraph(doc: WorkflowDoc): GraphLayoutColumns {
  const layout = layoutWorkflowGraph(doc);
  const columns = layout.columns as GraphLayoutColumns;
  Object.defineProperties(columns, {
    nodes: { value: layout.nodes, enumerable: false },
    edges: { value: layout.edges, enumerable: false },
    columns: { value: columns, enumerable: false },
    positions: { value: layout.positions, enumerable: false },
  });
  return columns;
}

export const layoutGraphWithDetails = layoutWorkflowGraph;
export const computeGraphLayout = layoutWorkflowGraph;

// ---------------------------------------------------------------------------
// Terminal canvas
// ---------------------------------------------------------------------------

// A terminal-sized upper bound keeps both the dense cell allocation and the
// returned row array bounded when a caller supplies extreme dimensions.  The
// renderer clips to these dimensions rather than attempting to allocate a
// canvas with width * height cells (or height empty output rows).
export const GRAPH_CANVAS_MAX_WIDTH = 512;
export const GRAPH_CANVAS_MAX_HEIGHT = 256;

function graphCanvasDimension(value: number, maximum: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(maximum, Math.max(0, Math.floor(value)));
}

/** A clipped character canvas.  Wide graphemes occupy a continuation cell;
 *  this keeps box geometry aligned even for non-ASCII def-derived labels. */
class GraphCanvas {
  readonly width: number;
  readonly height: number;
  private readonly cells: string[][];

  constructor(width: number, height: number) {
    // Keep the constructor safe as well as the public renderer boundary;
    // this prevents future callers from reintroducing an eager allocation.
    this.width = graphCanvasDimension(width, GRAPH_CANVAS_MAX_WIDTH);
    this.height = graphCanvasDimension(height, GRAPH_CANVAS_MAX_HEIGHT);
    this.cells = Array.from({ length: this.height }, () =>
      Array.from({ length: this.width }, () => " "),
    );
  }

  private clear(x: number, y: number): void {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return;
    const old = this.cells[y][x];
    // If x is the continuation of a wide character, clear its leading cell.
    if (old === "" && x > 0) this.cells[y][x - 1] = " ";
    // If x starts a wide character, clear its continuation cell too.
    if (visibleWidth(old) === 2 && x + 1 < this.width) {
      this.cells[y][x + 1] = " ";
    }
    this.cells[y][x] = " ";
  }

  put(x: number, y: number, value: string): void {
    if (y < 0 || y >= this.height || this.width === 0) return;
    const text = sanitizeGraphText(value);
    let cursor = x;
    for (const ch of Array.from(text)) {
      const w = visibleWidth(ch);
      if (w === 0) {
        // Keep combining marks with the preceding base character.
        if (cursor > x && cursor - 1 >= 0 && cursor - 1 < this.width) {
          this.cells[y][cursor - 1] += ch;
        }
        continue;
      }
      if (cursor < 0) {
        cursor += w;
        continue;
      }
      if (cursor + w > this.width) break;
      this.clear(cursor, y);
      this.cells[y][cursor] = ch;
      if (w === 2 && cursor + 1 < this.width) this.cells[y][cursor + 1] = "";
      cursor += w;
    }
  }

  line(y: number): string {
    return this.cells[y]?.join("") ?? "";
  }
}

function clipPlainText(text: string, width: number): string {
  if (width <= 0) return "";
  let out = "";
  let used = 0;
  for (const ch of Array.from(sanitizeGraphText(text))) {
    const w = visibleWidth(ch);
    if (used + w > width) break;
    out += ch;
    used += w;
  }
  return out;
}

function padPlainText(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function hLine(
  canvas: GraphCanvas,
  from: number,
  to: number,
  y: number,
  char = "─",
): void {
  if (from === to) {
    canvas.put(from, y, char);
    return;
  }
  const step = from < to ? 1 : -1;
  for (let x = from; ; x += step) {
    canvas.put(x, y, char);
    if (x === to) break;
  }
}

function vLine(
  canvas: GraphCanvas,
  x: number,
  from: number,
  to: number,
  char = "│",
): void {
  if (from === to) {
    canvas.put(x, from, char);
    return;
  }
  const step = from < to ? 1 : -1;
  for (let y = from; ; y += step) {
    canvas.put(x, y, char);
    if (y === to) break;
  }
}

interface BoxGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  column: number;
  row: number;
}

const NODE_HEIGHT = 4;
const MAX_NODE_WIDTH = 24;
const MIN_NODE_WIDTH = 13;

function edgeLabel(edge: GraphEdgeLayout): string {
  if (edge.label) return edge.label;
  // Match the web graph's useful fallback for an unlabelled if branch.  A
  // switch without a label is still identifiable as its default branch.
  if (edge.source?.type === "if") return edge.to;
  if (edge.source?.type === "switch") return "default";
  return "";
}

function edgeSummary(edge: GraphEdgeLayout, selected: boolean): string {
  const label = edgeLabel(edge);
  const kind = edge.kind === "map" ? " [map]" : "";
  return `${selected ? ">" : " "} ${displayString(edge.from)} → ${displayString(edge.to)}${label ? ` [${displayString(label)}]` : ""}${kind}`;
}

function drawNode(
  canvas: GraphCanvas,
  node: GraphNodeLayout,
  box: BoxGeometry,
  bodyHeight: number,
  selected: boolean,
  nodeRows: Set<number>,
  selectedRows: Set<number>,
  drawn: Set<string>,
): void {
  if (box.w < 4 || box.x >= canvas.width || box.y >= bodyHeight) return;
  const inner = box.w - 2;
  const id = displayString(node.id);
  const type = displayString(node.type || "?");
  const selectedMark = selected ? ">" : " ";
  const top = `┌${"─".repeat(inner)}┐`;
  const bottom = `└${"─".repeat(inner)}┘`;
  const lines = [
    top,
    `│${padPlainText(clipPlainText(`${selectedMark}${id}`, inner), inner)}│`,
    `│${padPlainText(clipPlainText(` [${type}]`, inner), inner)}│`,
    bottom,
  ];
  let drew = false;
  for (let i = 0; i < lines.length; i++) {
    const y = box.y + i;
    if (y < 1 || y >= bodyHeight) continue;
    canvas.put(box.x, y, lines[i]);
    nodeRows.add(y);
    if (selected) selectedRows.add(y);
    drew = true;
  }
  if (drew) drawn.add(node.id);
}

function drawEdge(
  canvas: GraphCanvas,
  edge: GraphEdgeLayout,
  boxes: Map<string, BoxGeometry>,
  bodyHeight: number,
  selected: boolean,
  edgeRows: Set<number>,
  selectedRows: Set<number>,
): void {
  const source = boxes.get(edge.from);
  const target = boxes.get(edge.to);
  if (
    !source ||
    !target ||
    (source.column === target.column && source.row === target.row)
  ) {
    if (source && source === target) {
      // A self-loop remains visible even though it has no forward column.
      const y = source.y;
      if (y >= 1 && y < bodyHeight) {
        canvas.put(source.x + source.w - 1, y, "↻");
        edgeRows.add(y);
        if (selected) selectedRows.add(y);
      }
    }
    return;
  }

  const mark = (y: number): void => {
    if (y >= 1 && y < bodyHeight) {
      edgeRows.add(y);
      if (selected) selectedRows.add(y);
    }
  };
  const sy = source.y + 1;
  const ty = target.y + 1;
  let labelX: number;
  let labelY: number;

  if (target.column > source.column) {
    const start = source.x + source.w;
    const end = target.x - 1;
    if (end < start || end < 0 || start >= canvas.width) return;
    if (sy === ty) {
      if (end > start) hLine(canvas, start, end - 1, sy);
      canvas.put(end, sy, "→");
      mark(sy);
      labelX = Math.max(start, Math.floor((start + end) / 2));
      labelY = sy - 1;
    } else {
      const mid = Math.floor((start + end) / 2);
      hLine(canvas, start, mid, sy);
      vLine(canvas, mid, sy, ty);
      hLine(canvas, mid, end, ty);
      canvas.put(end, ty, "→");
      mark(sy);
      mark(ty);
      labelX = mid + 1;
      labelY = Math.floor((sy + ty) / 2);
    }
  } else if (target.column < source.column) {
    // Back edges point left; the edge summary always retains the explicit
    // from → to direction as well.
    const start = source.x - 1;
    const end = target.x + target.w;
    if (end < start || start < 0 || end >= canvas.width) return;
    const mid = Math.floor((start + end) / 2);
    hLine(canvas, start, mid, sy);
    vLine(canvas, mid, sy, ty);
    hLine(canvas, mid, end, ty);
    canvas.put(end, ty, "←");
    mark(sy);
    mark(ty);
    labelX = mid + 1;
    labelY = Math.floor((sy + ty) / 2);
  } else if (target.row > source.row) {
    const x = source.x + Math.floor(source.w / 2);
    const from = source.y + source.h;
    const to = target.y - 1;
    if (to > from) {
      vLine(canvas, x, from, to - 1);
      canvas.put(x, to, "↓");
      mark(to);
    }
    labelX = x + 1;
    labelY = Math.floor((from + to) / 2);
  } else {
    // Backward edge within a cyclic column.  Route around the left side;
    // the summary below makes its direction unambiguous at any clipping.
    const x = source.x > 0 ? source.x - 1 : source.x + source.w;
    const from = source.y - 1;
    const to = target.y + target.h;
    vLine(canvas, x, to, from);
    canvas.put(x, to, "↑");
    mark(to);
    labelX = x + 1;
    labelY = Math.floor((from + to) / 2);
  }

  const label = edgeLabel(edge);
  if (label && labelY >= 1 && labelY < bodyHeight) {
    const text = `${selected ? ">" : ""}${displayString(label)}`;
    canvas.put(
      labelX,
      labelY,
      clipPlainText(text, Math.max(1, canvas.width - labelX)),
    );
    mark(labelY);
  }
}

function isLayout(value: WorkflowDoc | GraphLayout): value is GraphLayout {
  const candidate = value as GraphLayout;
  return (
    Array.isArray(candidate?.nodes) &&
    Array.isArray(candidate?.edges) &&
    Array.isArray(candidate?.columns)
  );
}

/**
 * Render a graph into exactly `height` clipped terminal lines.
 *
 * `docOrLayout` may be a WorkflowDoc or an already-computed layout.  The
 * renderer never adds positions to the document.  Selected nodes get a `>`
 * inside their box; selected edges get an accented wire and a `> from → to`
 * summary.  The summary also keeps selection visible when a wire is clipped.
 */
export function renderWorkflowGraph(
  docOrLayout: WorkflowDoc | GraphLayout,
  width: number,
  height: number,
  options: GraphRenderOptions = {},
): string[] {
  const w = graphCanvasDimension(width, GRAPH_CANVAS_MAX_WIDTH);
  const h = graphCanvasDimension(height, GRAPH_CANVAS_MAX_HEIGHT);
  if (h === 0) return [];
  if (w === 0) return Array.from({ length: h }, () => "");
  const layout = isLayout(docOrLayout)
    ? docOrLayout
    : layoutWorkflowGraph(docOrLayout);
  const selection = options.selection ?? options.selected ?? null;
  const selectedNode =
    options.selectedNode !== undefined
      ? options.selectedNode
      : selection?.kind === "node"
        ? (selection.id ?? null)
        : null;
  const selectedEdge =
    options.selectedEdge !== undefined
      ? options.selectedEdge
      : selection?.kind === "edge"
        ? (selection.idx ?? null)
        : null;
  const nodeById = new Map(
    layout.nodes.map((node) => [node.id, node] as [string, GraphNodeLayout]),
  );
  const selectedNodeDef =
    selectedNode !== null ? nodeById.get(selectedNode) : undefined;
  const selectedEdgeDef =
    selectedEdge !== null
      ? layout.edges.find((edge) => edge.index === selectedEdge)
      : undefined;
  const hasSelection = Boolean(selectedNodeDef || selectedEdgeDef);
  const reserveSummary = hasSelection && h >= 3;
  const bodyHeight = reserveSummary ? h - 1 : h;
  const canvas = new GraphCanvas(w, h);
  const nodeRows = new Set<number>();
  const edgeRows = new Set<number>();
  const selectedRows = new Set<number>();

  canvas.put(0, 0, " graph · g list");
  if (layout.nodes.length === 0) {
    if (h > 1) canvas.put(0, 1, " no nodes yet — n adds one");
  }

  const columns = layout.columns.length
    ? layout.columns
    : [{ depth: 0, nodes: layout.nodes.map((node) => node.id) }];
  let rowCount = 1;
  for (const column of columns) {
    rowCount = Math.max(rowCount, column.nodes.length);
  }
  const columnCount = Math.max(1, columns.length);
  const availableWidth = Math.max(0, w - 2);
  const columnGap = columnCount > 2 ? 1 : 4;
  const rawNodeWidth = Math.floor(
    (availableWidth - columnGap * (columnCount - 1)) / columnCount,
  );
  const nodeWidth = Math.max(
    MIN_NODE_WIDTH,
    Math.min(MAX_NODE_WIDTH, rawNodeWidth),
  );
  const verticalSpace = bodyHeight - 1 - rowCount * NODE_HEIGHT;
  const rowGap = Math.max(
    0,
    Math.min(2, Math.floor(verticalSpace / Math.max(1, rowCount - 1))),
  );
  const boxBottom = 1 + (rowCount - 1) * (NODE_HEIGHT + rowGap) + NODE_HEIGHT;
  const useBoxes =
    w >= 16 &&
    bodyHeight >= 8 &&
    rawNodeWidth >= MIN_NODE_WIDTH &&
    boxBottom + (layout.edges.length > 0 ? 2 : 1) <= bodyHeight;

  if (useBoxes) {
    const boxes = new Map<string, BoxGeometry>();
    for (const column of columns) {
      column.nodes.forEach((id, row) => {
        const node = nodeById.get(id);
        if (!node) return;
        boxes.set(id, {
          x: 1 + column.depth * (nodeWidth + columnGap),
          y: 1 + row * (NODE_HEIGHT + rowGap),
          w: nodeWidth,
          h: NODE_HEIGHT,
          column: column.depth,
          row,
        });
      });
    }

    // Wires are drawn first; boxes then cleanly cover their endpoints.
    for (const edge of layout.edges) {
      drawEdge(
        canvas,
        edge,
        boxes,
        bodyHeight,
        edge.index === selectedEdge,
        edgeRows,
        selectedRows,
      );
    }
    const drawnNodes = new Set<string>();
    let maxBottom = 0;
    for (const node of layout.nodes) {
      const box = boxes.get(node.id);
      if (!box) continue;
      drawNode(
        canvas,
        node,
        box,
        bodyHeight,
        node.id === selectedNode,
        nodeRows,
        selectedRows,
        drawnNodes,
      );
      if (box.y < bodyHeight && box.y + box.h > 1) {
        // Include a partially visible box when finding the legend start;
        // otherwise legends can paint over its clipped bottom rows.
        maxBottom = Math.max(maxBottom, Math.min(bodyHeight, box.y + box.h));
      }
    }

    // Self-loops have no forward gap to route through.  Draw their glyphs
    // after the boxes, just outside the right border, so the box pass cannot
    // erase them.  The edge legend remains a fallback at the right clip.
    for (const edge of layout.edges) {
      if (edge.from !== edge.to) continue;
      const box = boxes.get(edge.from);
      if (!box) continue;
      const x = box.x + box.w;
      const y = box.y + 1;
      if (x >= canvas.width || y < 1 || y >= bodyHeight) continue;
      canvas.put(x, y, "↻");
      edgeRows.add(y);
      if (edge.index === selectedEdge) selectedRows.add(y);
    }

    // Use any remaining rows for a compact directed-edge legend.  This is
    // also what keeps labels visible for back edges and self-loops.
    let summaryY = Math.max(1, maxBottom + 1);
    for (const edge of layout.edges) {
      if (summaryY >= bodyHeight) break;
      const selected = edge.index === selectedEdge;
      canvas.put(0, summaryY, edgeSummary(edge, selected));
      edgeRows.add(summaryY);
      if (selected) selectedRows.add(summaryY);
      summaryY++;
    }
    // If a selected node was clipped, its summary is the final fallback;
    // normally the reserved bottom row below already provides it.
    if (
      selectedNodeDef &&
      !drawnNodes.has(selectedNodeDef.id) &&
      !reserveSummary
    ) {
      canvas.put(
        0,
        h - 1,
        `> node ${displayString(selectedNodeDef.id)} [${displayString(selectedNodeDef.type)}]`,
      );
      selectedRows.add(h - 1);
    }
  } else {
    // Very narrow/short panes use a compact, still editable projection:
    // node rows retain ids/types and the edge legend retains directions and
    // branch labels.  No node is silently removed from the layout.
    let row = 1;
    const orderedNodes = columns.flatMap((column) =>
      column.nodes
        .map((id) => nodeById.get(id))
        .filter((node): node is GraphNodeLayout => Boolean(node)),
    );
    for (const node of orderedNodes) {
      if (row >= bodyHeight) break;
      const selected = node.id === selectedNode;
      canvas.put(
        0,
        row,
        `${selected ? ">" : " "} ${displayString(node.id)} [${displayString(node.type || "?")}]`,
      );
      nodeRows.add(row);
      if (selected) selectedRows.add(row);
      row++;
    }
    for (const edge of layout.edges) {
      if (row >= bodyHeight) break;
      const selected = edge.index === selectedEdge;
      canvas.put(0, row, edgeSummary(edge, selected));
      edgeRows.add(row);
      if (selected) selectedRows.add(row);
      row++;
    }
  }

  if (hasSelection && reserveSummary) {
    const y = h - 1;
    if (selectedEdgeDef) {
      canvas.put(0, y, edgeSummary(selectedEdgeDef, true));
    } else if (selectedNodeDef) {
      canvas.put(
        0,
        y,
        `> node ${displayString(selectedNodeDef.id)} [${displayString(selectedNodeDef.type)}]`,
      );
    }
    selectedRows.add(y);
  } else if (hasSelection && h > 0) {
    // Tiny terminals cannot spare a separate summary row; overwrite the
    // last line rather than losing the selection indicator altogether.
    const y = h - 1;
    if (selectedEdgeDef) canvas.put(0, y, edgeSummary(selectedEdgeDef, true));
    else if (selectedNodeDef)
      canvas.put(
        0,
        y,
        `> node ${displayString(selectedNodeDef.id)} [${displayString(selectedNodeDef.type)}]`,
      );
    selectedRows.add(y);
  }

  const palette = options.palette;
  const accent = palette?.accent ?? ((s: string) => s);
  const bold = palette?.bold ?? ((s: string) => s);
  const muted = palette?.muted ?? ((s: string) => s);
  const dim = palette?.dim ?? ((s: string) => s);
  const out: string[] = [];
  for (let y = 0; y < h; y++) {
    let line = truncateToWidth(canvas.line(y), w);
    if (selectedRows.has(y)) line = accent(line);
    else if (nodeRows.has(y)) line = bold(line);
    else if (edgeRows.has(y)) line = muted(line);
    else if (y === 0) line = dim(line);
    out.push(line);
  }
  return out;
}

export const renderGraph = renderWorkflowGraph;
