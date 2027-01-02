"use strict";
/* Workflow editor (docs/workflows.md — plan step 8).
 *
 * CSP-compliant classic script (external file, no inline handlers).
 * The graph has a free-form canvas: nodes are draggable HTML divs with
 * transient pan/zoom state; layoutGraph below remains the pure deterministic
 * Auto layout reset (exposed on window for the test harness). Wires are an
 * SVG overlay drawn from transient node positions after each render/drag.
 * All document changes go through the shared
 * validator (workflow.validate op) — the SAME validator the server's
 * workflow.save and the runner use, so a green "valid" means runnable.
 */

// `WfHistory` is not an import: wf-history.js is a classic <script> loaded
// before this file and exposes `window.WfHistory` (CSP forbids modules/inline
// code here), and the call site below guards it with `typeof`, so a missing
// script degrades to "no history" instead of throwing. Declared for no-undef.
/* global WfHistory */

// ── tiny dom/post helpers ─────────────────────────────────────────────────
/**
 * Look up a runtime HTML id. The classic editor builds several controls
 * dynamically, so callers intentionally use the element-specific DOM API.
 * @param {string} id
 * @returns {any}
 */
const $ = (id) => document.getElementById(id);
// HTML escaping — resolved LAZILY at call time (the same pattern app.js
// uses for its bare-name `esc` global): the CANONICAL implementation is the
// esc.js module, loaded as a DEFERRED <script type="module"> in
// workflow.html. Module scripts evaluate after the document parses, while
// this classic script runs eagerly — a top-level bind would therefore see
// `window.esc` undefined and freeze the inline fallback for the life of the
// page, even though the canonical module loads moments later. Lazy
// resolution means the browser uses esc.js for every real call (the first
// `esc` call needs boot's fetch round-trip, which is strictly after module
// evaluation), and the fallback below covers only the module-load gap.
// The fallback MUST keep producing the SAME output as esc.js for the same
// input — the same 5-char set (& < > " '); esc.js is pinned by its node
// unit test and the fallback's parity by the differential test in
// workflow.test.ts.
const fallbackEsc = (/** @type {any} */ s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      /** @type {Record<string, string>} */ ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
const wfEsc = (/** @type {any} */ s) =>
  typeof window.esc === "function" ? window.esc(s) : fallbackEsc(s);

let wfAuthPromptOpen = false;

function showWorkflowAuthPrompt(/** @type {any} */ message) {
  if (wfAuthPromptOpen) return;
  wfAuthPromptOpen = true;
  const overlay = document.createElement("div");
  overlay.id = "wfAuthOverlay";
  overlay.className = "auth-overlay";
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:1000;display:flex;align-items:center;" +
    "justify-content:center;background:rgba(0,0,0,.55)";
  const card = document.createElement("div");
  card.className = "auth-card";
  const title = document.createElement("div");
  title.className = "auth-title";
  title.textContent = "Password required";
  const text = document.createElement("div");
  text.className = "auth-text";
  text.textContent =
    "This dashboard is password protected. Enter the password set with /web-ui-password.";
  const input = document.createElement("input");
  input.type = "password";
  input.autocomplete = "current-password";
  input.placeholder = "password";
  const errEl = document.createElement("div");
  errEl.className = "auth-error";
  errEl.textContent = message || "";
  const btn = document.createElement("button");
  btn.textContent = "Unlock";
  const submit = async () => {
    const pw = input.value;
    if (!pw) {
      errEl.textContent = "enter a password";
      return;
    }
    btn.disabled = true;
    errEl.textContent = "";
    let status;
    try {
      const res = await fetch("/api/ops", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Web-UI-Password": pw,
        },
        body: JSON.stringify({ op: "stream_ticket" }),
      });
      status = res.status;
    } catch {
      status = 0;
    } finally {
      input.value = "";
    }
    if (status === 200) {
      location.reload();
      return;
    }
    btn.disabled = false;
    errEl.textContent =
      status === 401
        ? "wrong password"
        : status
          ? `HTTP ${status}`
          : "server unreachable";
  };
  btn.addEventListener("click", () => void submit());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void submit();
  });
  card.append(title, text, input, errEl, btn);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  input.focus();
}

function postOp(/** @type {any} */ op) {
  // No credential header: an authed browser rides the HttpOnly session
  // cookie. A missing/expired session gets the same one-shot password
  // prompt as the dashboard instead of a dead-end HTTP 401.
  return fetch("/api/ops", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(op),
  }).then(async (res) => {
    let body;
    try {
      body = await res.json();
    } catch {
      body = {};
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) body = {};
    if (res.status === 401) {
      showWorkflowAuthPrompt(body.error);
      body.ok = false;
      body.error = body.error || "authentication required";
    } else if (!res.ok && !body.ok)
      body.error = body.error || `HTTP ${res.status}`;
    return body;
  });
}

// ── state ─────────────────────────────────────────────────────────────────
/** @typedef {Record<string, any>} WorkflowDoc */
/** @typedef {{dir: string, name: string, doc: WorkflowDoc, editRevision: number}} WorkflowSnapshot */
const wfState = {
  dir: "", // storage cwd (from ?dir=; allowlist-verified by the server)
  name: "", // workflow name (editable in the bar)
  scope: "", // "" | "project" | "global" | "bundled" — loaded doc source
  doc: /** @type {WorkflowDoc} */ ({
    nodes: {},
    edges: /** @type {any[]} */ ([]),
    args: {},
  }),
  agents: /** @type {any[]} */ ([]), // workflow.agents catalog (subagent inspector select)
  snippets: /** @type {any[]} */ ([]), // workflow.templates → code-snippet palette
  selectedNode: /** @type {string|null} */ (null), // node id
  selectedEdge: /** @type {number|null} */ (null), // index into doc.edges
  wiringFrom: /** @type {string|null} */ (null), // click-to-wire: source node id (next node click = target)
  validateTimer: /** @type {any} */ (null),
  validateSeq: 0,
  validatePending: false,
  validatePromise: /** @type {any} */ (null),
  savePending: false,
  saveSeq: 0,
  runPending: false,
  runToken: 0,
  runStopped: false,
  runPollInFlight: /** @type {any} */ (null),
  runPollToken: /** @type {any} */ (null),
  runPollChild: /** @type {any} */ (null),
  runPollSeq: 0,
  loadError: "",
  loadErrorBlocking: false,
  history: /** @type {any} */ (null), // WfHistory snapshot stack (undo/redo)
  // Transient canvas state. Node positions and pan/zoom deliberately live
  // outside doc: they are view state and are never serialized by
  // currentDoc()/workflow.save.
  positions: /** @type {Record<string, {x: number, y: number}>} */ (
    Object.create(null)
  ),
  graphView: { x: 0, y: 0, scale: 1 },
  graphDrag: /** @type {any} */ (null),
  graphDragFrame: /** @type {any} */ (null),
  graphSuppressClick: false,
  graphElements: /** @type {Map<any, any>} */ (new Map()),
  graphMeasurements: /** @type {Map<any, any>} */ (new Map()),
  graphWireElements: /** @type {Map<any, any>} */ (new Map()),
  graphCanvasSize: /** @type {any} */ (null),
  editRevision: 0,
  graphRevision: 0,
  graphAutoPositions: /** @type {any} */ (null),
  graphAutoRevision: -1,
  runTimer: /** @type {any} */ (null),
  runChild: /** @type {any} */ (null),
  loaded: false,
};

function currentDoc() {
  const d = wfState.doc || {};
  const doc = { ...d };
  // Canvas geometry is view state, never workflow content. Drop a stale
  // positions field even when an older/hand-edited file contains one.
  delete doc.positions;
  return {
    // Preserve extension/unknown top-level fields loaded from disk. The
    // editor intentionally knows only the core workflow shape; dropping
    // unrecognised fields here would make every save destructive.
    ...doc,
    name: wfState.name,
    version: 1,
    description: typeof d.description === "string" ? d.description : undefined,
    // Optional registration bindings (workflow-as-command / workflow-as-tool,
    // persisted by /register-workflow-*). The server's workflow.save writes
    // the doc VERBATIM (no merge from disk), so dropping these here would
    // silently delete them from the saved file — carry them through when
    // present. `undefined` is dropped by JSON.stringify, so a workflow
    // without bindings serializes byte-identically to before.
    command: typeof d.command === "string" ? d.command : undefined,
    tool: typeof d.tool === "string" ? d.tool : undefined,
    toolDescription:
      typeof d.toolDescription === "string" ? d.toolDescription : undefined,
    args: d.args || {},
    nodes: d.nodes || {},
    edges: d.edges || [],
  };
}

// ── layoutGraph (PURE) ────────────────────────────────────────────────────
/** Match workflow-graph.ts's total string coercion, including objects with
 *  a null prototype (String() can throw for those). */
function graphSafeString(/** @type {any} */ value) {
  try {
    return String(value ?? "");
  } catch {
    return "";
  }
}

/**
 * Columnar auto-arrangement: columns by longest-path depth (entry nodes =
 * column 0; depth(n) = 1 + max(depth(preds))), rows in topological (Kahn)
 * order so a column reads in execution order. Cyclic docs never finish
 * Kahn's queue — the stranded nodes land in one extra column after the
 * deepest (deterministic: ids insertion order, then lexical).
 *
 * @param {{nodes?: Record<string, any>, edges?: Array<any>}|null} doc
 * @returns {Array<{depth: number, nodes: string[]}>} one entry per column
 *   (ascending depth), each with its node ids in row order.
 */
function layoutGraph(doc) {
  // Keep this algorithm in parity with workflow-runner/workflow-graph.ts:
  // Kahn processes only acyclic nodes; every unprocessed node (including
  // the downstream frontier of a cycle) shares the final stranded column.
  if (!doc || typeof doc !== "object") return [];
  const nodes =
    doc.nodes && typeof doc.nodes === "object"
      ? doc.nodes
      : Object.create(null);
  let ids;
  try {
    ids = Object.keys(nodes);
  } catch {
    return [];
  }
  const known = new Set(ids);
  const preds = /** @type {Map<string, string[]>} */ (
    new Map(ids.map((id) => [id, []]))
  );
  const succs = /** @type {Map<string, string[]>} */ (
    new Map(ids.map((id) => [id, []]))
  );
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  for (const edge of edges) {
    if (!edge || typeof edge !== "object") continue;
    const from = graphSafeString(edge.from);
    const to = graphSafeString(edge.to);
    if (known.has(from) && known.has(to)) {
      preds.get(to)?.push(from);
      succs.get(from)?.push(to);
    }
  }
  const remaining = /** @type {Map<string, number>} */ (
    new Map(ids.map((id) => [id, preds.get(id)?.length ?? 0]))
  );
  const depth = /** @type {Map<string, number>} */ (new Map());
  const queue = ids.filter((id) => remaining.get(id) === 0);
  const queued = new Set(queue);
  for (const id of queue) depth.set(id, 0);
  const topo = /** @type {string[]} */ ([]);
  const processed = /** @type {Set<string>} */ (new Set());
  // Indexed queue: large disconnected graphs do not pay Array.shift's
  // quadratic copying cost. The queued set also makes duplicate edges and
  // self-loops harmless to the processing pass.
  for (let qi = 0; qi < queue.length; qi += 1) {
    const id = queue[qi];
    if (processed.has(id)) continue;
    processed.add(id);
    topo.push(id);
    const d = depth.get(id) ?? 0;
    for (const next of succs.get(id) || []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, d + 1));
      const left = (remaining.get(next) ?? 0) - 1;
      remaining.set(next, left);
      if (left === 0 && !queued.has(next)) {
        queued.add(next);
        queue.push(next);
      }
    }
  }
  let maxDepth = -1;
  for (const d of depth.values()) maxDepth = Math.max(maxDepth, d);
  const strandedDepth = maxDepth + 1;
  const topoPos = /** @type {Map<string, number>} */ (
    new Map(topo.map((id, i) => [id, i]))
  );
  const byDepth = /** @type {Map<number, string[]>} */ (new Map());
  for (const id of ids) {
    const d = processed.has(id) ? (depth.get(id) ?? 0) : strandedDepth;
    const column = byDepth.get(d) || [];
    column.push(id);
    byDepth.set(d, column);
  }
  return [...byDepth.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([d, column]) => {
      column.sort((/** @type {any} */ a, /** @type {any} */ b) => {
        const ap = topoPos.get(a) ?? Number.MAX_SAFE_INTEGER;
        const bp = topoPos.get(b) ?? Number.MAX_SAFE_INTEGER;
        return ap - bp || a.localeCompare(b);
      });
      return { depth: d, nodes: column };
    });
}
window.layoutGraph = layoutGraph;

// ── rendering / free-form canvas ─────────────────────────────────────────
const GRAPH_NODE_W = 168;
const GRAPH_NODE_H = 64;
const GRAPH_COL_GAP = 220;
const GRAPH_ROW_GAP = 104;
const GRAPH_MARGIN = 40;

function automaticGraphPositions() {
  if (
    wfState.graphAutoPositions &&
    wfState.graphAutoRevision === wfState.graphRevision
  ) {
    return wfState.graphAutoPositions;
  }
  const positions = Object.create(null);
  for (const col of layoutGraph(wfState.doc)) {
    col.nodes.forEach((id, row) => {
      positions[id] = {
        x: GRAPH_MARGIN + col.depth * GRAPH_COL_GAP,
        y: GRAPH_MARGIN + row * GRAPH_ROW_GAP,
      };
    });
  }
  wfState.graphAutoPositions = positions;
  wfState.graphAutoRevision = wfState.graphRevision;
  return positions;
}

function ensureGraphPositions() {
  const nodes = (wfState.doc && wfState.doc.nodes) || {};
  const ids = Object.keys(nodes);
  const next = Object.create(null);
  let automatic = null;
  for (const id of ids) {
    const old = wfState.positions[id];
    if (old && Number.isFinite(old.x) && Number.isFinite(old.y)) {
      // Reuse position objects as well as the dictionary's values. Drag and
      // selection-only renders must not invalidate every cached extent.
      next[id] = old;
      continue;
    }
    // Do not recompute the whole layout on every render when all existing
    // positions are still valid; only a newly-added node needs the cache.
    automatic ??= automaticGraphPositions();
    const auto = automatic[id];
    next[id] = auto
      ? { x: auto.x, y: auto.y }
      : { x: GRAPH_MARGIN, y: GRAPH_MARGIN };
  }
  wfState.positions = next;
  return next;
}

function applyGraphView() {
  const canvas = $("wfGraphCanvas");
  const view = wfState.graphView;
  if (canvas) {
    canvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
  }
  const zoom = $("wfZoomLabel");
  if (zoom) zoom.textContent = `${Math.round(view.scale * 100)}%`;
}

function autoLayoutGraph() {
  // Reset only the view. This is intentionally not a document mutation:
  // positions never enter undo history or workflow JSON. Always rebuild the
  // automatic layout so a reset also picks up any direct doc mutation.
  wfState.graphAutoPositions = null;
  wfState.graphAutoRevision = -1;
  const automatic = automaticGraphPositions();
  wfState.positions = Object.create(null);
  for (const id of Object.keys(automatic)) {
    wfState.positions[id] = { x: automatic[id].x, y: automatic[id].y };
  }
  wfState.graphView = { x: 0, y: 0, scale: 1 };
  renderGraph();
}

function sizeGraphCanvas() {
  let maxX = 0;
  let maxY = 0;
  for (const id of Object.keys(wfState.positions)) {
    const p = wfState.positions[id];
    if (!p) continue;
    const el = wfState.graphElements.get(id);
    let h = wfState.graphMeasurements.get(id);
    if (h === undefined) {
      // Cache the real anchor height once per render; drag frames and wire
      // drawing then reuse it instead of forcing layout on every pointer move.
      const measured = el ? el.offsetHeight : 0;
      h = measured || GRAPH_NODE_H;
      wfState.graphMeasurements.set(id, h);
    }
    maxX = Math.max(maxX, p.x + GRAPH_NODE_W);
    maxY = Math.max(maxY, p.y + h);
  }
  const width = Math.max(1200, maxX + GRAPH_MARGIN * 2);
  const height = Math.max(800, maxY + GRAPH_MARGIN * 2);
  const sizeKey = `${width}x${height}`;
  if (wfState.graphCanvasSize === sizeKey) return;
  wfState.graphCanvasSize = sizeKey;
  const cols = $("wfNodeColumns");
  const svg = $("wfWires");
  const canvas = $("wfGraphCanvas");
  if (cols) {
    cols.style.width = `${width}px`;
    cols.style.height = `${height}px`;
  }
  if (svg) {
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  if (canvas) {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }
}

function renderGraph() {
  const cols = $("wfNodeColumns");
  if (!cols) return;
  const positions = ensureGraphPositions();
  const ids = Object.keys((wfState.doc && wfState.doc.nodes) || {});
  // Build nodes through DOM APIs rather than an HTML attribute string. HTML
  // parsing normalizes CR/CRLF and replaces NUL, which would make two distinct
  // ids collapse to the same dataset key.
  const fragment = document.createDocumentFragment();
  for (const id of ids) {
    const def = wfState.doc.nodes[id] || {};
    const el = document.createElement("div");
    el.className =
      "wf-node" +
      (wfState.selectedNode === id ? " selected" : "") +
      (wfState.wiringFrom === id ? " wire-mode" : "");
    el.dataset.node = id;
    const idEl = document.createElement("div");
    idEl.className = "wf-node-id";
    idEl.textContent = id;
    const typeEl = document.createElement("div");
    typeEl.className = "wf-node-type";
    typeEl.textContent = graphSafeString(def.type || "?");
    el.append(idEl, typeEl);
    fragment.append(el);
  }
  if (!ids.length) {
    const empty = document.createElement("div");
    empty.className = "wf-muted wf-empty-graph";
    empty.textContent = "no nodes yet — add one in the inspector →";
    fragment.append(empty);
  }
  cols.replaceChildren(fragment);
  wfState.graphElements = new Map();
  wfState.graphMeasurements = new Map();
  for (const el of cols.querySelectorAll(".wf-node[data-node]")) {
    if (el.dataset.node !== undefined)
      wfState.graphElements.set(el.dataset.node, el);
  }
  // Set geometry through CSSOM rather than inline style attributes so the
  // editor remains compatible with the strict style-src 'self' CSP.
  for (const id of ids) {
    const el = wfState.graphElements.get(id);
    const p = positions[id];
    if (el && p) {
      el.style.left = `${p.x}px`;
      el.style.top = `${p.y}px`;
    }
  }
  sizeGraphCanvas();
  applyGraphView();
  drawWires();
}

/** Selection/wiring changes do not mutate the document, validation input, or
 *  undo history. Update only classes and leave all node/wire identities intact. */
function renderGraphSelection() {
  for (const [id, el] of wfState.graphElements) {
    el.classList.toggle("selected", wfState.selectedNode === id);
    el.classList.toggle("wire-mode", wfState.wiringFrom === id);
  }
  updateWireSelection();
}

function updateWireSelection() {
  for (const [edge, record] of wfState.graphWireElements || []) {
    record.path.classList.toggle("wire-active", wfState.selectedEdge === edge);
  }
}

function graphNodePoint(/** @type {any} */ id, /** @type {any} */ source) {
  const key = graphSafeString(id);
  const p = wfState.positions[key];
  if (!p) return null;
  const el = wfState.graphElements.get(key);
  let h = wfState.graphMeasurements.get(key);
  if (h === undefined) {
    // jsdom (and nodes whose contents have not laid out yet) has no offset
    // height. The fallback is also a stable wire anchor during a drag.
    const measured = el ? el.offsetHeight : 0;
    h = measured || GRAPH_NODE_H;
    wfState.graphMeasurements.set(key, h);
  }
  return source
    ? { x: p.x + GRAPH_NODE_W, y: p.y + h / 2 }
    : { x: p.x, y: p.y + h / 2 };
}

function setSvgAttr(
  /** @type {any} */ el,
  /** @type {any} */ name,
  /** @type {any} */ value,
) {
  const next = String(value);
  if (el.getAttribute(name) !== next) el.setAttribute(name, next);
}

function drawWires() {
  const svg = $("wfWires");
  if (!svg) return;
  if (!wfState.graphWireElements) wfState.graphWireElements = new Map();
  const edges = Array.isArray(wfState.doc.edges) ? wfState.doc.edges : [];
  const desired = [];
  const desiredIndices = new Set();
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (!e || typeof e !== "object") continue;
    const from = graphSafeString(e.from);
    const to = graphSafeString(e.to);
    const a = graphNodePoint(from, true);
    const b = graphNodePoint(to, false);
    if (!a || !b) continue;
    const x1 = a.x;
    const y1 = a.y;
    const x2 = b.x;
    const y2 = b.y;
    const mx = (x1 + x2) / 2;
    const srcDef = (wfState.doc.nodes || {})[from];
    const srcType = srcDef && srcDef.type;
    const rawLabel = typeof e.label === "string" && e.label ? e.label : "";
    // An `if` edge the user has not labelled yet still gets a name — the
    // branch it leads to — so the graph shows both arms immediately.
    const label = rawLabel || (srcType === "if" ? to : "");
    desired.push({
      index: i,
      d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
      className:
        "wf-wire" +
        (wfState.selectedEdge === i ? " wire-active" : "") +
        (e.kind === "map" ? " wire-map" : "") +
        (srcType === "switch" || srcType === "if" ? " wire-branch" : ""),
      label,
      labelX: mx,
      labelY: (y1 + y2) / 2 - 6,
    });
    desiredIndices.add(i);
  }

  for (const item of desired) {
    const i = item.index;
    let record = wfState.graphWireElements.get(i);
    if (!record) {
      const path = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "path",
      );
      path.setAttribute("data-edge", String(i));
      svg.append(path);
      record = { path, label: null };
      wfState.graphWireElements.set(i, record);
    } else if (record.path.parentNode !== svg) {
      svg.append(record.path);
    }
    setSvgAttr(record.path, "data-edge", i);
    setSvgAttr(record.path, "class", item.className);
    setSvgAttr(record.path, "d", item.d);
    if (item.label && !record.label) {
      record.label = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "text",
      );
      record.label.setAttribute("class", "wf-wire-label");
      svg.append(record.label);
    } else if (!item.label && record.label) {
      record.label.remove();
      record.label = null;
    }
    if (record.label) {
      if (record.label.parentNode !== svg) svg.append(record.label);
      setSvgAttr(record.label, "x", item.labelX);
      setSvgAttr(record.label, "y", item.labelY);
      setSvgAttr(record.label, "text-anchor", "middle");
      if (record.label.textContent !== item.label)
        record.label.textContent = item.label;
    }
  }
  for (const [i, record] of wfState.graphWireElements) {
    if (desiredIndices.has(i)) continue;
    record.path.remove();
    record.label?.remove();
    wfState.graphWireElements.delete(i);
  }
}

// ── inspector ─────────────────────────────────────────────────────────────
/** The node ids this node can reference in a template: its wired normal
 *  inputs (any source node id) — the runner only resolves {{id}} for wired
 *  inputs, so chips are exactly the incoming-edge sources. */
function inputNodeIds(/** @type {any} */ nodeId) {
  const out = new Set();
  for (const e of wfState.doc.edges || []) {
    if (e && e.to === nodeId) out.add(e.from);
  }
  return [...out];
}

function hasMapInput(/** @type {any} */ nodeId) {
  return (wfState.doc.edges || []).some(
    (/** @type {any} */ e) => e && e.to === nodeId && e.kind === "map",
  );
}

/** {{ref}} chips for a template field (subagent task / gate prompt). */
function refChips(/** @type {any} */ nodeId) {
  const chips = [];
  for (const [name] of Object.entries(wfState.doc.args || {}))
    chips.push({ ref: `args.${name}`, label: `args.${name}`, cls: "arg" });
  for (const id of inputNodeIds(nodeId))
    chips.push({ ref: id, label: id, cls: "node" });
  if (hasMapInput(nodeId))
    for (const r of ["item", "index", "count"])
      chips.push({ ref: r, label: r, cls: "map" });
  return chips;
}

function chipHtml(/** @type {any} */ chips) {
  if (!chips.length) return "";
  return (
    '<div class="wf-chips" data-chips>' +
    chips
      .map(
        (/** @type {any} */ c) =>
          `<button type="button" class="wf-chip" data-ref="{{${wfEsc(c.ref)}}}" title="insert {{${wfEsc(c.ref)}}}">{{${wfEsc(c.ref)}}}</button>`,
      )
      .join("") +
    "</div>"
  );
}

function agentOptions(/** @type {any} */ selected) {
  const opts = ['<option value="">(choose…)</option>'];
  for (const a of wfState.agents) {
    const sel = a.name === selected ? " selected" : "";
    opts.push(
      `<option value="${wfEsc(a.name)}"${sel}>${wfEsc(a.name)}</option>`,
    );
  }
  return opts.join("");
}

function nodeInspector(/** @type {any} */ id) {
  const def = wfState.doc.nodes[id] || {};
  const t = def.type;
  let fields;
  if (t === "subagent") {
    fields = `
      <label>Agent</label>
      <select data-field="agent">${agentOptions(def.agent || "")}</select>
      <label>Prompt ({{ref}} chips insert at the cursor)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="task" rows="7" placeholder="e.g. Summarize: {{upstream}}">${wfEsc(def.task || "")}</textarea>
      <label>Model override (optional)</label>
      <input type="text" data-field="model" value="${wfEsc(def.model || "")}" placeholder="default" />
      <label>Thinking override (optional)</label>
      <input type="text" data-field="thinking" value="${wfEsc(def.thinking || "")}" placeholder="default (off|minimal|low|medium|high)" />`;
  } else if (t === "code") {
    fields = `
      <label>Code (receives <code>input</code> = upstream value; returns a string or string[])</label>
      <div class="wf-chips" data-snippets>
        ${wfState.snippets
          .map(
            (s) =>
              `<button type="button" class="wf-chip" data-snippet="${wfEsc(s.id || s.name || "")}" title="${wfEsc(s.description || s.name || "")}">${wfEsc(s.label || s.name || s.id || "snippet")}</button>`,
          )
          .join("")}
      </div>
      <textarea data-field="code" rows="10" spellcheck="false" placeholder="(ctx) => ctx.inputs.someNode" aria-label="code node body">${wfEsc(def.code || "")}</textarea>`;
  } else if (t === "split") {
    const inc = inputNodeIds(id);
    fields = `
      <label>Input node (single normal input)</label>
      <select data-field="input">${['<option value="">(wire one…)</option>'].concat(inc.map((n) => `<option value="${wfEsc(n)}"${n === def.input ? " selected" : ""}>${wfEsc(n)}</option>`)).join("")}</select>
      <label>Delimiter (empty string = split on whitespace)</label>
      <input type="text" data-field="delimiter" value="${wfEsc(def.delimiter === undefined ? "-" : def.delimiter)}" />
      <label><input type="checkbox" data-field="trim" ${def.trim ? "checked" : ""} /> trim pieces</label>
      <label><input type="checkbox" data-field="dropEmpty" ${def.dropEmpty ? "checked" : ""} /> drop empty pieces</label>`;
  } else if (t === "join") {
    const inc = inputNodeIds(id);
    fields = `
      <label>Input node (single normal input)</label>
      <select data-field="input">${['<option value="">(wire one…)</option>'].concat(inc.map((n) => `<option value="${wfEsc(n)}"${n === def.input ? " selected" : ""}>${wfEsc(n)}</option>`)).join("")}</select>
      <label>Delimiter (empty string = newline)</label>
      <input type="text" data-field="delimiter" value="${wfEsc(def.delimiter === undefined ? "\n" : def.delimiter)}" />`;
  } else if (t === "gate") {
    fields = `
      <label>Prompt (shown to the user together with the gated value — one outgoing edge, the approve path)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="prompt" rows="4" placeholder="Approve this?">${wfEsc(def.prompt || "")}</textarea>`;
  } else if (t === "if") {
    const op = ifOpOf(def);
    const opOpts = [["", "(truthiness: non-empty)"]]
      .concat(IF_OPS.map((o) => [o, o]))
      .map(
        ([v, label]) =>
          `<option value="${wfEsc(v)}"${v === op ? " selected" : ""}>${wfEsc(label)}</option>`,
      )
      .join("");
    fields = `
      <label>Value to test ({{ref}} chip; evaluated at run time)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="input" rows="2" placeholder="e.g. {{status}}">${wfEsc(def.input || "")}</textarea>
      <label>Predicate (no predicate = test non-empty)</label>
      <select data-field="ifOp">${opOpts}</select>
      ${
        op === ""
          ? ""
          : `<label>Compare against</label>
             <input type="text" data-field="${wfEsc(op)}" value="${wfEsc(def[op] || "")}" spellcheck="false" />`
      }
      <div class="wf-muted">wire two edges out of this node, labelled <code>true</code> and <code>false</code></div>`;
  } else if (t === "action") {
    const kind = def.action || "notify";
    const kindOpts = ACTION_KINDS.map(
      (a) =>
        `<option value="${wfEsc(a)}"${a === kind ? " selected" : ""}>${wfEsc(a)}</option>`,
    ).join("");
    const body =
      kind === "notify"
        ? `<label>Message ({{ref}} chips)</label>
           ${chipHtml(refChips(id))}
           <textarea data-field="message" rows="3" placeholder="Review is done: {{reviewer}}">${wfEsc(def.message || "")}</textarea>`
        : kind === "write_file"
          ? `<label>Path (literal — NOT a template; relative to the working directory, or ~)</label>
             <input type="text" data-field="path" value="${wfEsc(def.path || "")}" spellcheck="false" placeholder="plans/report.md" />
             <label>Content ({{ref}} chips)</label>
             ${chipHtml(refChips(id))}
             <textarea data-field="content" rows="8" spellcheck="false" placeholder="# Report\n\n{{writer}}">${wfEsc(def.content || "")}</textarea>`
          : `<label>Operation</label>
             <select data-field="op">
               <option value="enter"${def.op !== "exit" ? " selected" : ""}>enter</option>
               <option value="exit"${def.op === "exit" ? " selected" : ""}>exit</option>
             </select>
             <div class="wf-muted">Plannotator's planning phase. A run that enters always leaves it when it ends.</div>`;
    fields = `
      <label>Kind</label>
      <select data-field="action">${kindOpts}</select>
      ${body}`;
  } else if (t === "switch") {
    fields = `
      <label>Value to switch on ({{ref}} chip; evaluated at run time)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="input" rows="2" placeholder="e.g. {{status}}">${wfEsc(def.input || "")}</textarea>
      <label>Cases — evaluated in order, first match wins (label = the outgoing edge's label)</label>
      ${caseRowsHtml(def)}`;
  } else {
    fields = '<div class="wf-muted">unknown node type</div>';
  }
  const outCount = (wfState.doc.edges || []).filter(
    (/** @type {any} */ e) => e && e.from === id,
  ).length;
  return `
    <h3>Node: ${wfEsc(id)} <span class="wf-muted">(${wfEsc(t)})</span></h3>
    ${fields}
    <label>Rename node id</label>
    <input type="text" id="wfRenameInput" value="${wfEsc(id)}" spellcheck="false" />
    <div class="wf-actions">
      ${
        wfState.wiringFrom === id
          ? '<button type="button" data-act="wiring" class="wire-mode">wiring… (click a target node, Esc cancels)</button>'
          : '<button type="button" data-act="wire">Start wiring →</button>'
      }
      <button type="button" data-act="rename">Rename</button>
      <button type="button" data-act="delnode" data-del="${wfEsc(id)}">Delete</button>
    </div>
    <div class="wf-muted" style="margin-top:8px">${outCount} outgoing edge(s) · ${inputNodeIds(id).length} incoming</div>`;
}

function edgeInspector(/** @type {any} */ idx) {
  const e = (wfState.doc.edges || [])[idx] || {};
  const src = wfState.doc.nodes[e.from];
  const isSwitch = !!src && src.type === "switch";
  const isIf = !!src && src.type === "if";
  const kindOpts = `
    <option value="normal"${e.kind !== "map" ? " selected" : ""}>normal</option>
    <option value="map"${e.kind === "map" ? " selected" : ""}>map (fan-out)</option>`;
  return `
    <h3>Edge: ${wfEsc(e.from || "?")} → ${wfEsc(e.to || "?")}</h3>
    <label>Kind</label>
    <select data-field="kind">${kindOpts}</select>
    ${
      isSwitch
        ? `<label>Case label (the case that takes this edge; must be a case label of the switch)</label>
           <input type="text" data-field="label" value="${wfEsc(e.label || "")}" spellcheck="false" />`
        : isIf
          ? `<label>Branch (an if node has exactly two outgoing edges: true and false)</label>
             <select data-field="label">
               <option value=""${!e.label ? " selected" : ""}>(none…)</option>
               <option value="true"${e.label === "true" ? " selected" : ""}>true</option>
               <option value="false"${e.label === "false" ? " selected" : ""}>false</option>
             </select>`
          : ""
    }
    ${
      e.kind === "map"
        ? `<label>Fan-out limit (optional, ≤ maxFanOut)</label><input type="number" min="1" data-field="limit" value="${wfEsc(e.limit ?? "")}" placeholder="none" />"`
        : ""
    }
    <div class="wf-actions">
      <button type="button" data-act="deledge">Delete edge</button>
    </div>
    <div class="wf-muted" style="margin-top:8px">map edges fan out one invocation per item (split/code source); a node takes at most one map input.</div>`;
}

function workflowInspector() {
  const args = wfState.doc.args || {};
  const argRows = Object.entries(args)
    .map(([k, v]) => {
      const def = v && typeof v === "object" ? v : {};
      return `<div class="wf-arg-row">
        <input type="text" data-argkey="${wfEsc(k)}" value="${wfEsc(k)}" spellcheck="false" />
        <input type="text" data-argdefault="${wfEsc(k)}" value="${wfEsc(def.default || "")}" placeholder="default (optional)" />
        <input type="text" data-argdesc="${wfEsc(k)}" value="${wfEsc(def.description || "")}" placeholder="description (optional)" />
        <label class="wf-inline"><input type="checkbox" data-argreq="${wfEsc(k)}" ${def.required ? "checked" : ""} /> required</label>
        <button type="button" data-act="delarg" data-arg="${wfEsc(k)}" title="remove arg">×</button>
      </div>`;
    })
    .join("");
  const nodeTypes = [
    "subagent",
    "code",
    "split",
    "join",
    "switch",
    "if",
    "gate",
    "action",
  ];
  return `
    <h3>Workflow ${wfState.name ? "“" + wfEsc(wfState.name) + "”" : "(unnamed)"}</h3>
    <div class="wf-muted" style="margin-bottom:8px">${wfEsc(wfState.dir || "no dir")} — saves to project scope</div>
    <h3>Arguments (referenced as {{args.NAME}})</h3>
    ${argRows || '<div class="wf-muted">no args</div>'}
    <div class="wf-actions"><button type="button" data-act="addarg">＋ Add arg</button></div>
    <h3>Add node</h3>
    <div class="wf-actions">
      ${nodeTypes.map((t) => `<button type="button" data-act="addnode" data-type="${t}">＋ ${t}</button>`).join("")}
    </div>
    <h3>Usage</h3>
    <div class="wf-muted">
      Click a node → edit it. “Start wiring →” then click a target node to
      connect (Esc cancels). Click a wire to edit/delete it. Templates load
      a starter graph. Validate is live; Save refuses a red state.
    </div>`;
}

function renderInspector() {
  const box = $("wfInspector");
  if (wfState.selectedEdge !== null && wfState.selectedEdge !== undefined) {
    box.innerHTML = edgeInspector(wfState.selectedEdge);
  } else if (wfState.selectedNode) {
    box.innerHTML = nodeInspector(wfState.selectedNode);
  } else {
    box.innerHTML = workflowInspector();
  }
}

// ── graph mutations ───────────────────────────────────────────────────────
function hasNodeDef(/** @type {any} */ nodes, /** @type {any} */ id) {
  return Boolean(nodes && Object.prototype.hasOwnProperty.call(nodes, id));
}

function setNodeDef(
  /** @type {any} */ nodes,
  /** @type {any} */ id,
  /** @type {any} */ def,
) {
  // defineProperty also handles the magic "__proto__" key as a real own
  // property instead of changing the nodes object's prototype.
  Object.defineProperty(nodes, id, {
    value: def,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function uniqueNodeId(/** @type {any} */ type) {
  const ids = Object.keys(wfState.doc.nodes || {});
  if (!ids.includes(type)) return type;
  let i = 2;
  while (ids.includes(`${type}${i}`)) i++;
  return `${type}${i}`;
}

function addNode(/** @type {any} */ type) {
  const id = uniqueNodeId(type);
  const def =
    type === "subagent"
      ? { type, agent: "", task: "" }
      : type === "code"
        ? { type, code: "" }
        : type === "split"
          ? { type, input: "", delimiter: "-", trim: true, dropEmpty: true }
          : type === "join"
            ? { type, input: "", delimiter: "\n" }
            : type === "switch"
              ? {
                  type,
                  input: "",
                  cases: [{ label: "default", default: true }],
                }
              : type === "if"
                ? { type, input: "" }
                : type === "action"
                  ? { type, action: "notify", message: "" }
                  : { type, prompt: "" };
  wfState.doc.nodes = wfState.doc.nodes || {};
  setNodeDef(wfState.doc.nodes, id, def);
  wfState.selectedNode = id;
  wfState.selectedEdge = null;
  afterChange();
}

function deleteNode(/** @type {any} */ id) {
  if (!hasNodeDef(wfState.doc.nodes, id)) return;
  delete wfState.doc.nodes[id];
  delete wfState.positions[id];
  wfState.doc.edges = (
    Array.isArray(wfState.doc.edges) ? wfState.doc.edges : []
  ).filter((e) => !e || (e.from !== id && e.to !== id));
  if (wfState.selectedNode === id) wfState.selectedNode = null;
  if (wfState.wiringFrom === id) wfState.wiringFrom = null;
  wfState.selectedEdge = null;
  afterChange();
}

function escapeRegExp(/** @type {any} */ value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite one complete {{ref}}, preserving the author's whitespace. */
function rewriteTemplateReference(
  /** @type {any} */ template,
  /** @type {any} */ oldRef,
  /** @type {any} */ newRef,
) {
  const re = new RegExp(`(\\{\\{\\s*)${escapeRegExp(oldRef)}(\\s*\\}\\})`, "g");
  return template.replace(
    re,
    (
      /** @type {any} */ _match,
      /** @type {any} */ prefix,
      /** @type {any} */ suffix,
    ) => `${prefix}${newRef}${suffix}`,
  );
}

/** Rewrite refs only in fields the runner actually treats as templates. */
function rewriteTemplateFields(
  /** @type {any} */ nodes,
  /** @type {any} */ oldRef,
  /** @type {any} */ newRef,
) {
  for (const def of Object.values(nodes || {})) {
    if (!def || typeof def !== "object") continue;
    if (def.type === "subagent" && typeof def.task === "string") {
      def.task = rewriteTemplateReference(def.task, oldRef, newRef);
    }
    if (
      (def.type === "switch" || def.type === "if") &&
      typeof def.input === "string"
    ) {
      def.input = rewriteTemplateReference(def.input, oldRef, newRef);
    }
    if (def.type === "gate" && typeof def.prompt === "string") {
      def.prompt = rewriteTemplateReference(def.prompt, oldRef, newRef);
    }
    if (def.type === "action") {
      if (def.action === "notify" && typeof def.message === "string") {
        def.message = rewriteTemplateReference(def.message, oldRef, newRef);
      } else if (
        def.action === "write_file" &&
        typeof def.content === "string"
      ) {
        def.content = rewriteTemplateReference(def.content, oldRef, newRef);
      }
    }
  }
}

function renameNode(/** @type {any} */ oldId, /** @type {any} */ newId) {
  if (!hasNodeDef(wfState.doc.nodes, oldId)) return;
  newId = String(newId || "").trim();
  if (!newId || newId === oldId) return;
  if (hasNodeDef(wfState.doc.nodes, newId)) {
    flash("node id already exists");
    return;
  }
  const doc = wfState.doc;
  setNodeDef(doc.nodes, newId, doc.nodes[oldId]);
  delete doc.nodes[oldId];
  for (const e of Array.isArray(doc.edges) ? doc.edges : []) {
    if (!e || typeof e !== "object") continue;
    if (e.from === oldId) e.from = newId;
    if (e.to === oldId) e.to = newId;
  }
  for (const def of Object.values(doc.nodes)) {
    if (
      def &&
      (def.type === "split" || def.type === "join") &&
      typeof def.input === "string" &&
      def.input === oldId
    ) {
      def.input = newId;
    }
  }
  rewriteTemplateFields(doc.nodes, oldId, newId);
  if (wfState.positions[oldId]) {
    wfState.positions[newId] = wfState.positions[oldId];
    delete wfState.positions[oldId];
  }
  wfState.selectedNode = newId;
  afterChange();
}

function addEdge(/** @type {any} */ from, /** @type {any} */ to) {
  if (!from || !to || from === to) return;
  const edges = (wfState.doc.edges = Array.isArray(wfState.doc.edges)
    ? wfState.doc.edges
    : []);
  const src = wfState.doc.nodes[from];
  const isSwitch = !!src && src.type === "switch";
  // Labeled edges: wiring from a switch attaches the next UNWIRED case
  // label (cases live in the switch inspector; "default" when none).
  let label;
  if (isSwitch) {
    const branches = Array.isArray(src.cases)
      ? src.cases
          .filter((/** @type {any} */ c) => c && typeof c.label === "string")
          .map((/** @type {any} */ c) => c.label)
      : [];
    const used = new Map();
    for (const e of edges) {
      if (e.from !== from) continue;
      const l = typeof e.label === "string" && e.label ? e.label : "default";
      used.set(l, (used.get(l) ?? 0) + 1);
    }
    label =
      branches.find((/** @type {any} */ b) => !(used.get(b) ?? 0)) ??
      branches[0] ??
      "default";
  }
  // Wiring out of an `if` attaches the next UNWIRED branch label: the first
  // wire becomes "true", the second "false" (the only two labels the
  // validator accepts), so a freshly wired if reads as a branch immediately.
  let ifLabel;
  if (src && src.type === "if") {
    const used = new Set(
      edges.filter((e) => e.from === from && e.label).map((e) => e.label),
    );
    ifLabel = ["true", "false"].find((l) => !used.has(l));
  }
  const isBranch = isSwitch || !!ifLabel;
  const labelKey = isSwitch ? label : ifLabel;
  const dup = edges.some(
    (e) =>
      e.from === from &&
      e.to === to &&
      (!isBranch || (e.label ?? "") === labelKey),
  );
  if (dup) return;
  // gate: exactly one outgoing edge (validator enforces; UI enforces early
  // so the user gets the reason instead of a red graph).
  if (
    wfState.doc.nodes[from] &&
    wfState.doc.nodes[from].type === "gate" &&
    edges.some((e) => e && e.from === from)
  ) {
    flash("gate nodes have exactly one outgoing edge");
    return;
  }
  edges.push(isBranch ? { from, to, label: labelKey } : { from, to });
  wfState.selectedEdge = edges.length - 1;
  wfState.selectedNode = null;
  afterChange();
}

function deleteEdge(/** @type {any} */ idx) {
  const edges = Array.isArray(wfState.doc.edges) ? wfState.doc.edges : [];
  wfState.doc.edges = edges;
  if (idx < 0 || idx >= edges.length) return;
  edges.splice(idx, 1);
  wfState.selectedEdge = null;
  afterChange();
}

/** Case operator precedence for display (a case has exactly one). */
const CASE_OPS = ["equals", "notEquals", "contains", "matches"];

// The `if` node's predicate operators — the same four a switch case takes
// (mirrors IF_OPS in _shared/workflow-def).
const IF_OPS = CASE_OPS;
// The `action` node's variants (mirrors ACTION_KINDS in _shared/workflow-def).
const ACTION_KINDS = ["notify", "write_file", "plan_phase"];

/** The predicate an `if` node carries ("" = test non-empty). */
function ifOpOf(/** @type {any} */ def) {
  for (const op of IF_OPS) if (typeof def?.[op] === "string") return op;
  return "";
}

/**
 * Pick an `if` node's predicate operator: the current value MOVES to the new
 * operator (mirrors the TUI's setIfPredicateOp) and "" (truthiness) drops the
 * predicate entirely. Re-renders so the value field appears/disappears — the
 * def is NEVER re-keyed, so the inspector never re-renders mid-keystroke.
 */
function setIfOp(/** @type {any} */ nodeId, /** @type {any} */ op) {
  const def = (wfState.doc.nodes || {})[nodeId];
  if (!def || def.type !== "if") return;
  const prevOp = ifOpOf(def);
  const prevVal = prevOp === "" ? "" : String(def[prevOp] || "");
  for (const o of IF_OPS) delete def[o];
  if (op !== "") def[op] = prevVal;
  afterChange();
}

function caseOp(/** @type {any} */ c) {
  if (c && c.default === true) return "default";
  for (const op of CASE_OPS) if (c && c[op] !== undefined) return op;
  return "equals";
}

/** Case rows for a switch node (label + operator + value per row). */
function caseRowsHtml(/** @type {any} */ def) {
  const cases = Array.isArray(def && def.cases) ? def.cases : [];
  const rows = cases
    .map((/** @type {any} */ c, /** @type {any} */ i) => {
      const label =
        c && typeof c.label === "string" && c.label ? c.label : `case${i + 1}`;
      const op = caseOp(c);
      const val = op === "default" ? "" : c ? String(c[op] ?? "") : "";
      return `
        <div class="wf-branch-row">
          <input type="text" data-casekey="${wfEsc(label)}" value="${wfEsc(label)}" spellcheck="false" title="case label — matches the outgoing edge's label" />
          <select data-caseop="${wfEsc(label)}" title="operator">
            ${CASE_OPS.map((o) => `<option value="${o}"${o === op ? " selected" : ""}>${o}</option>`).join("")}
            <option value="default"${op === "default" ? " selected" : ""}>default</option>
          </select>
          <input type="text" data-caseval="${wfEsc(label)}" value="${wfEsc(val)}" placeholder="${op === "matches" ? "regex" : "value"}" ${op === "default" ? "disabled" : ""} />
          <button type="button" data-act="delcase" data-case="${wfEsc(label)}" title="remove case">×</button>
        </div>`;
    })
    .join("");
  return (
    rows +
    '<div class="wf-actions"><button type="button" data-act="addcase">＋ Add case</button></div>' +
    '<div class="wf-muted">Wire the switch’s outgoing edges after adding cases — wiring auto-assigns the next unwired label. A case label with no outgoing edge (or vice versa) is a validation error.</div>'
  );
}

/** Switch-node case row editing (label rename, operator, value). */
function onCaseInput(/** @type {any} */ t) {
  const def = wfState.selectedNode
    ? wfState.doc.nodes[wfState.selectedNode]
    : null;
  if (!def || def.type !== "switch" || !Array.isArray(def.cases)) return;
  const key =
    t.dataset.casekey !== undefined
      ? t.dataset.casekey
      : t.dataset.caseop !== undefined
        ? t.dataset.caseop
        : t.dataset.caseval;
  const idx = def.cases.findIndex(
    (/** @type {any} */ c) => c && c.label === key,
  );
  if (idx === -1) return;
  if (t.dataset.casekey !== undefined) {
    const c = def.cases[idx];
    const oldKey = c.label;
    const newKey = t.value.trim();
    if (newKey && newKey !== oldKey) {
      const clash = def.cases.some(
        (/** @type {any} */ cc, /** @type {any} */ j) =>
          j !== idx && cc && cc.label === newKey,
      );
      if (clash) {
        t.value = oldKey;
      } else {
        c.label = newKey;
        // Relabel this switch's outgoing edges carrying the old label.
        for (const e of wfState.doc.edges || []) {
          if (e.from === wfState.selectedNode && e.label === oldKey)
            e.label = newKey;
        }
        renderInspector();
      }
    } else if (newKey) {
      t.value = oldKey;
    }
  } else if (t.dataset.caseop !== undefined) {
    const c = def.cases[idx];
    const prevOp = caseOp(c);
    const prevVal = prevOp === "default" ? "" : String(c[prevOp] ?? "");
    const nc = /** @type {Record<string, any>} */ ({ label: c.label });
    if (t.value === "default") nc.default = true;
    else nc[t.value] = prevVal;
    def.cases[idx] = nc;
    renderInspector();
  } else if (t.dataset.caseval !== undefined) {
    const c = def.cases[idx];
    const op = caseOp(c);
    if (op !== "default") c[op] = t.value;
  }
  scheduleValidate();
}

/** Add a case to the selected switch node (first unused `caseN` label). */
function addCase() {
  const def = wfState.selectedNode
    ? wfState.doc.nodes[wfState.selectedNode]
    : null;
  if (!def || def.type !== "switch") return;
  if (!Array.isArray(def.cases)) def.cases = [];
  let i = def.cases.length + 1;
  while (def.cases.some((/** @type {any} */ c) => c && c.label === `case${i}`))
    i++;
  def.cases.push({ label: `case${i}`, equals: "" });
  renderInspector();
  scheduleValidate();
}

/** Remove a case from the selected switch node (outgoing edges keeping
 *  the removed label are flagged by the validator — re-point them). */
function deleteCase(/** @type {any} */ label) {
  const def = wfState.selectedNode
    ? wfState.doc.nodes[wfState.selectedNode]
    : null;
  if (!def || def.type !== "switch" || !Array.isArray(def.cases)) return;
  def.cases = def.cases.filter(
    (/** @type {any} */ c) => !(c && c.label === label),
  );
  renderInspector();
  scheduleValidate();
}

function afterChange() {
  if (wfState.loadError && !wfState.loadErrorBlocking) wfState.loadError = "";
  wfState.graphRevision += 1;
  wfState.graphAutoPositions = null;
  renderGraph();
  renderInspector();
  commitHistory();
  scheduleValidate();
}

// ── history (undo/redo — pure logic in wf-history.js) ───────────────────────
function commitHistory() {
  if (wfState.history && wfState.history.commit(wfState.doc)) {
    updateHistoryButtons();
  }
}

function resetHistory() {
  if (!wfState.history) return;
  wfState.history.reset(wfState.doc);
  updateHistoryButtons();
}

function clearStaleSelection() {
  if (
    wfState.selectedNode &&
    !hasNodeDef(wfState.doc.nodes, wfState.selectedNode)
  ) {
    wfState.selectedNode = null;
  }
  const edges = Array.isArray(wfState.doc.edges) ? wfState.doc.edges : [];
  if (
    wfState.selectedEdge !== null &&
    wfState.selectedEdge !== undefined &&
    !edges[wfState.selectedEdge]
  ) {
    wfState.selectedEdge = null;
  }
  if (
    wfState.wiringFrom &&
    !hasNodeDef(wfState.doc.nodes, wfState.wiringFrom)
  ) {
    wfState.wiringFrom = null;
  }
}

function undoHistory() {
  const h = wfState.history;
  if (!h || !h.canUndo) return;
  commitHistory(); // keep an in-flight field edit instead of losing it
  const doc = h.undo();
  if (doc === null) return;
  wfState.doc = doc;
  clearStaleSelection();
  updateHistoryButtons();
  afterChange();
}

function redoHistory() {
  const h = wfState.history;
  if (!h || !h.canRedo) return;
  const doc = h.redo();
  if (doc === null) return;
  wfState.doc = doc;
  clearStaleSelection();
  updateHistoryButtons();
  afterChange();
}

function updateHistoryButtons() {
  const u = $("wfUndoBtn");
  const r = $("wfRedoBtn");
  if (u) u.disabled = !(wfState.history && wfState.history.canUndo);
  if (r) r.disabled = !(wfState.history && wfState.history.canRedo);
}

/** @param {string} msg */
function flash(msg) {
  const el = $("wfValidateStatus");
  el.textContent = msg;
  el.className = "wf-muted err";
  clearTimeout(flash.t);
  flash.t = setTimeout(() => {
    el.textContent = "";
    el.className = "wf-muted";
  }, 3000);
}
/** @type {ReturnType<typeof setTimeout> | undefined} */
flash.t = undefined;

// ── validation (shared validator, debounced) ──────────────────────────────
function updateRunButton() {
  const btn = $("wfRunBtn");
  if (btn) {
    btn.disabled = Boolean(
      !wfState.loaded ||
      wfState.runPending ||
      wfState.savePending ||
      wfState.validatePending ||
      wfState.validateTimer !== null ||
      wfState.loadError ||
      wfState.loadErrorBlocking,
    );
  }
  const save = $("wfSaveBtn");
  if (save) {
    save.disabled = Boolean(
      !wfState.loaded ||
      wfState.savePending ||
      wfState.runPending ||
      wfState.validatePending ||
      wfState.loadError ||
      wfState.loadErrorBlocking,
    );
  }
}

function scheduleValidate() {
  wfState.editRevision += 1;
  // Invalidate any response already in flight immediately; waiting for the
  // debounce timer to fire would leave a stale "valid" status visible.
  wfState.validateSeq += 1;
  clearTimeout(wfState.validateTimer);
  wfState.validateTimer = setTimeout(() => {
    wfState.validateTimer = null;
    void doValidate();
  }, 300);
  updateRunButton();
}

function workflowSnapshot() {
  const doc = currentDoc();
  // Freeze the exact graph that is validated and saved. Without this clone,
  // an edit made while validation is awaiting the network would be saved
  // under a different (unvalidated) snapshot.
  try {
    return {
      dir: wfState.dir,
      name: wfState.name,
      doc: structuredClone(doc),
      editRevision: wfState.editRevision,
    };
  } catch {
    return {
      dir: wfState.dir,
      name: wfState.name,
      doc: JSON.parse(JSON.stringify(doc)),
      editRevision: wfState.editRevision,
    };
  }
}

async function doValidate(
  /** @type {any} */ silent = false,
  snapshot = /** @type {WorkflowSnapshot|null} */ (null),
) {
  clearTimeout(wfState.validateTimer);
  wfState.validateTimer = null;
  const target = snapshot || workflowSnapshot();
  const seq = ++wfState.validateSeq;
  wfState.validatePending = true;
  updateRunButton();
  try {
    const res = await postOp({
      op: "workflow.validate",
      doc: target.doc,
      ...(target.dir ? { cwd: target.dir } : {}),
    });
    if (seq !== wfState.validateSeq) return false; // a newer change superseded
    if (wfState.loadError) return Boolean(res.ok);
    const el = $("wfValidateStatus");
    if (res.ok) {
      el.textContent = "valid ✓";
      el.className = "ok";
    } else if (!silent) {
      el.textContent = `invalid: ${res.error || "validation failed"}`;
      el.className = "err";
    }
    return Boolean(res.ok);
  } catch (err) {
    if (seq === wfState.validateSeq && !silent && !wfState.loadError) {
      const el = $("wfValidateStatus");
      el.textContent = `invalid: ${err?.message || err}`;
      el.className = "err";
    }
    return false;
  } finally {
    if (seq === wfState.validateSeq) {
      wfState.validatePending = false;
      updateRunButton();
    }
  }
}

// ── save / load ───────────────────────────────────────────────────────────
async function saveWorkflowDoc(
  snapshot = /** @type {WorkflowSnapshot|null} */ (null),
) {
  if (wfState.savePending || (wfState.runPending && !snapshot)) return false;
  clearTimeout(wfState.validateTimer);
  wfState.validateTimer = null;
  const target = snapshot || workflowSnapshot();
  const targetRevision = target.editRevision;
  const documentChanged = () =>
    targetRevision !== undefined && targetRevision !== wfState.editRevision;
  const showDocumentChanged = () => {
    if (saveSeq === wfState.saveSeq) {
      const el = $("wfValidateStatus");
      el.textContent = "document changed; save again";
      el.className = "err";
    }
  };
  const saveSeq = ++wfState.saveSeq;
  wfState.savePending = true;
  updateRunButton();
  try {
    const ok = await doValidate(true, target);
    if (!ok || saveSeq !== wfState.saveSeq) {
      if (saveSeq === wfState.saveSeq) {
        const el = $("wfValidateStatus");
        el.textContent = "cannot save — invalid workflow (see status)";
        el.className = "err";
      }
      return false;
    }
    if (documentChanged()) {
      showDocumentChanged();
      return false;
    }
    const res = await postOp({
      op: "workflow.save",
      cwd: target.dir,
      name: target.name,
      doc: target.doc,
    });
    if (saveSeq !== wfState.saveSeq) return false;
    if (documentChanged()) {
      showDocumentChanged();
      return false;
    }
    const el = $("wfValidateStatus");
    if (res.ok) {
      if (!wfState.loadError) {
        el.textContent = `saved → ${res.path || "project scope"}`;
        el.className = "ok";
      }
      wfState.scope = "project";
      updateScopeNote();
      return true;
    }
    if (!wfState.loadError) {
      el.textContent = `save failed: ${res.error || "unknown error"}`;
      el.className = "err";
    }
    return false;
  } catch (err) {
    if (saveSeq === wfState.saveSeq && !wfState.loadError) {
      const el = $("wfValidateStatus");
      el.textContent = `save failed: ${err?.message || err}`;
      el.className = "err";
    }
    return false;
  } finally {
    if (saveSeq === wfState.saveSeq) {
      wfState.savePending = false;
      updateRunButton();
    }
  }
}

async function loadTemplate(/** @type {any} */ id) {
  const res = await postOp({ op: "workflow.templates" });
  if (!res.ok) {
    flash(`templates failed: ${res.error || ""}`);
    return;
  }
  const t = (res.templates || {})[id];
  if (!t) return;
  wfState.doc = {
    ...t,
    name: wfState.name || t.name || "workflow",
  };
  wfState.doc.nodes = wfState.doc.nodes || {};
  wfState.doc.edges = wfState.doc.edges || [];
  wfState.doc.args = wfState.doc.args || {};
  wfState.positions = Object.create(null);
  wfState.graphView = { x: 0, y: 0, scale: 1 };
  wfState.selectedNode = null;
  wfState.selectedEdge = null;
  wfState.wiringFrom = null;
  resetHistory();
  afterChange();
}

function updateScopeNote() {
  const el = $("wfScopeNote");
  el.textContent =
    wfState.scope === "global" || wfState.scope === "bundled"
      ? `(loaded from ${wfState.scope} — Save creates a project override)${wfState.scope === "bundled" ? "; bundled is read-only" : ""}`
      : wfState.scope
        ? `(scope: ${wfState.scope})`
        : "";
}

// ── free-form drag / pan / zoom ──────────────────────────────────────────
function graphClientPoint(/** @type {any} */ e) {
  return { x: e.clientX || 0, y: e.clientY || 0 };
}

function zoomGraph(
  /** @type {any} */ nextScale,
  /** @type {any} */ anchor = undefined,
) {
  const viewport = $("wfGraphViewport");
  const old = wfState.graphView;
  const scale = Math.max(0.35, Math.min(2.5, nextScale));
  const rect = anchor ? null : viewport?.getBoundingClientRect();
  const ax = anchor?.x ?? (rect ? rect.width / 2 : 0);
  const ay = anchor?.y ?? (rect ? rect.height / 2 : 0);
  // Keep the canvas point under the cursor stationary while zooming.
  wfState.graphView = {
    scale,
    x: ax - ((ax - old.x) / old.scale) * scale,
    y: ay - ((ay - old.y) / old.scale) * scale,
  };
  applyGraphView();
}

function beginGraphDrag(/** @type {any} */ e) {
  if (e.button !== undefined && e.button !== 0) return;
  if (e.target.closest("button, #wfGraphControls, #wfRunStatus")) return;
  const node = e.target.closest(".wf-node[data-node]");
  const wire = e.target.closest("path[data-edge]");
  if (wire) return;
  const point = graphClientPoint(e);
  if (wfState.graphDragFrame !== null) {
    if (typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(wfState.graphDragFrame);
    }
    wfState.graphDragFrame = null;
  }
  if (node) {
    const id = node.dataset.node;
    const p = wfState.positions[id];
    if (!p) return;
    wfState.graphDrag = {
      mode: "node",
      id,
      startX: point.x,
      startY: point.y,
      currentX: point.x,
      currentY: point.y,
      originX: p.x,
      originY: p.y,
      moved: false,
    };
  } else {
    wfState.graphDrag = {
      mode: "pan",
      startX: point.x,
      startY: point.y,
      currentX: point.x,
      currentY: point.y,
      originX: wfState.graphView.x,
      originY: wfState.graphView.y,
      moved: false,
    };
  }
}

function applyGraphDrag() {
  const drag = wfState.graphDrag;
  if (!drag) return;
  const dx = drag.currentX - drag.startX;
  const dy = drag.currentY - drag.startY;
  if (drag.mode === "node") {
    const p = wfState.positions[drag.id];
    if (!p) return;
    p.x = drag.originX + dx / wfState.graphView.scale;
    p.y = drag.originY + dy / wfState.graphView.scale;
    const el = wfState.graphElements.get(drag.id);
    if (el) {
      el.style.left = `${p.x}px`;
      el.style.top = `${p.y}px`;
    }
    sizeGraphCanvas();
    drawWires();
  } else {
    wfState.graphView.x = drag.originX + dx;
    wfState.graphView.y = drag.originY + dy;
    applyGraphView();
  }
}

function scheduleGraphDrag() {
  if (wfState.graphDragFrame !== null) return;
  const raf = window.requestAnimationFrame;
  if (typeof raf !== "function") {
    applyGraphDrag();
    return;
  }
  let callbackRan = false;
  const frame = raf(() => {
    callbackRan = true;
    wfState.graphDragFrame = null;
    applyGraphDrag();
  });
  // Some DOM shims invoke the callback synchronously and return undefined;
  // do not leave a bogus pending frame in that case.
  if (!callbackRan) wfState.graphDragFrame = frame ?? 0;
}

function moveGraphDrag(/** @type {any} */ e) {
  const drag = wfState.graphDrag;
  if (!drag) return;
  const point = graphClientPoint(e);
  drag.currentX = point.x;
  drag.currentY = point.y;
  const dx = point.x - drag.startX;
  const dy = point.y - drag.startY;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
  drag.moved = true;
  wfState.graphSuppressClick = true;
  scheduleGraphDrag();
}

function endGraphDrag() {
  if (wfState.graphDragFrame !== null) {
    const frame = wfState.graphDragFrame;
    wfState.graphDragFrame = null;
    if (typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frame);
    }
    // Never lose the final pointer position when pointerup arrives before
    // the scheduled animation frame.
    applyGraphDrag();
  }
  wfState.graphDrag = null;
  // The click immediately following pointerup is suppressed; a later
  // ordinary click is not. The timeout also covers synthetic test events.
  if (wfState.graphSuppressClick) {
    setTimeout(() => {
      wfState.graphSuppressClick = false;
    }, 0);
  }
}

// ── editor run/status controls ───────────────────────────────────────────
function renderEditorRunStatus(
  /** @type {any} */ run,
  /** @type {any} */ childId,
) {
  const el = $("wfRunStatus");
  if (!el) return;
  if (!run) {
    el.textContent = `child ${childId} — no workflow marker yet`;
    return;
  }
  const nodes = Object.entries(run.nodes || {})
    .map(([id, value]) => `${id}:${value?.status || "?"}`)
    .join(" · ");
  el.textContent = `child ${childId} · ${run.runId || "run"} · ${run.status || "running"}${nodes ? ` · ${nodes}` : ""}`;
  if (run.error) el.textContent += ` · ${run.error}`;
}

function editorRunCurrent(
  /** @type {any} */ childId,
  /** @type {any} */ token,
) {
  return (
    token === wfState.runToken &&
    childId === wfState.runChild &&
    !wfState.runStopped
  );
}

function scheduleEditorRunPoll(
  /** @type {any} */ childId,
  /** @type {any} */ token,
) {
  if (!editorRunCurrent(childId, token)) return;
  if (wfState.runTimer !== null) clearTimeout(wfState.runTimer);
  wfState.runTimer = setTimeout(() => {
    wfState.runTimer = null;
    void pollEditorRun(childId, token);
  }, 1000);
}

async function pollEditorRun(
  /** @type {any} */ childId,
  token = wfState.runToken,
) {
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0) return;
  if (!editorRunCurrent(childId, token)) return;
  if (
    wfState.runPollInFlight &&
    wfState.runPollToken === token &&
    wfState.runPollChild === childId
  )
    return wfState.runPollInFlight;
  const pollSeq = ++wfState.runPollSeq;
  const promise = (async () => {
    try {
      const res = await postOp({ op: "workflow.status", child: childId });
      if (!editorRunCurrent(childId, token) || pollSeq !== wfState.runPollSeq)
        return;
      const closed =
        res.probe === "closed" ||
        res.closed === true ||
        res.exited === true ||
        res.childStatus === "dead" ||
        res.childStatus === "closed";
      if (!res.ok) {
        if (closed) {
          wfState.runStopped = true;
          const status = $("wfRunStatus");
          if (status)
            status.textContent = `child ${childId} exited — no workflow marker`;
        }
        return;
      }
      if (res.run) renderEditorRunStatus(res.run, childId);
      else if (closed)
        $("wfRunStatus").textContent =
          `child ${childId} exited — no workflow marker`;
      else if (res.probe === "transient")
        $("wfRunStatus").textContent =
          `child ${childId} — status temporarily unavailable; retrying…`;
      else
        $("wfRunStatus").textContent =
          `child ${childId} — no workflow marker yet`;
      const terminal =
        res.run && ["ok", "failed", "rejected"].includes(res.run.status);
      if (closed || (terminal && res.probe !== "transient")) {
        wfState.runStopped = true;
        if (wfState.runTimer !== null) clearTimeout(wfState.runTimer);
        wfState.runTimer = null;
      }
    } catch {
      // A failed status request is transient; the finally schedules a retry.
    } finally {
      if (editorRunCurrent(childId, token)) {
        scheduleEditorRunPoll(childId, token);
      }
    }
  })();
  wfState.runPollInFlight = promise;
  wfState.runPollToken = token;
  wfState.runPollChild = childId;
  promise
    .finally(() => {
      if (wfState.runPollInFlight === promise) {
        wfState.runPollInFlight = null;
        wfState.runPollToken = null;
        wfState.runPollChild = null;
      }
    })
    .catch(() => {});
  return promise;
}

async function runWorkflowFromEditor() {
  if (wfState.runPending || wfState.savePending) return;
  if (!wfState.loaded || wfState.loadErrorBlocking) return;
  if (!wfState.dir || !wfState.name) {
    flash("choose a directory and workflow name first");
    return;
  }
  if (wfState.loadError) {
    const status = $("wfRunStatus");
    if (status) status.textContent = wfState.loadError;
    return;
  }
  const token = ++wfState.runToken;
  wfState.runPending = true;
  wfState.runStopped = false;
  wfState.runPollSeq += 1;
  wfState.runPollInFlight = null;
  wfState.runPollToken = null;
  wfState.runPollChild = null;
  if (wfState.runTimer !== null) clearTimeout(wfState.runTimer);
  wfState.runTimer = null;
  clearTimeout(wfState.validateTimer);
  wfState.validateTimer = null;
  updateRunButton();
  const status = $("wfRunStatus");
  if (status) status.textContent = "validating and saving…";
  try {
    const snapshot = workflowSnapshot();
    // Validate and save this exact snapshot before spawning. A second Run
    // click is guarded by runPending, and a newer token makes every old
    // completion harmless.
    const saved = await saveWorkflowDoc(snapshot);
    if (!saved || token !== wfState.runToken) return;
    const res = await postOp({
      op: "workflow.run",
      cwd: snapshot.dir,
      name: snapshot.name,
    });
    if (token !== wfState.runToken) return;
    if (!res.ok) {
      if (status)
        status.textContent = `run failed: ${res.error || "unknown error"}`;
      return;
    }
    const childId = Number(res.childId);
    if (!Number.isInteger(childId) || childId <= 0) {
      if (status)
        status.textContent = "run failed: server returned no child id";
      return;
    }
    wfState.runChild = childId;
    wfState.runStopped = false;
    renderEditorRunStatus({ runId: "starting", status: "running" }, childId);
    void pollEditorRun(childId, token);
  } catch (err) {
    if (token === wfState.runToken && status) {
      status.textContent = `run failed: ${err?.message || err}`;
    }
  } finally {
    if (token === wfState.runToken) {
      wfState.runPending = false;
      updateRunButton();
    }
  }
}

// ── event wiring (CSP: no inline handlers) ────────────────────────────────
function wireEvents() {
  $("wfBackBtn").addEventListener("click", () => {
    window.location.href = "/";
  });
  $("wfSaveBtn").addEventListener("click", () => void saveWorkflowDoc());
  $("wfValidateBtn").addEventListener("click", () => void doValidate());
  $("wfUndoBtn").addEventListener("click", undoHistory);
  $("wfRedoBtn").addEventListener("click", redoHistory);
  $("wfRunBtn").addEventListener("click", () => void runWorkflowFromEditor());
  $("wfAutoLayoutBtn").addEventListener("click", autoLayoutGraph);
  $("wfZoomInBtn").addEventListener("click", () =>
    zoomGraph(wfState.graphView.scale * 1.2),
  );
  $("wfZoomOutBtn").addEventListener("click", () =>
    zoomGraph(wfState.graphView.scale / 1.2),
  );

  const viewport = $("wfGraphViewport");
  viewport.addEventListener("pointerdown", beginGraphDrag);
  viewport.addEventListener(
    "wheel",
    (/** @type {any} */ e) => {
      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomGraph(wfState.graphView.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), {
        x: (e.clientX || 0) - rect.left,
        y: (e.clientY || 0) - rect.top,
      });
    },
    { passive: false },
  );
  document.addEventListener("pointermove", moveGraphDrag);
  document.addEventListener("pointerup", endGraphDrag);
  document.addEventListener("pointercancel", endGraphDrag);

  const nameInput = $("wfNameInput");
  nameInput.addEventListener("input", () => {
    wfState.name = nameInput.value.trim();
    wfState.loadError = "";
    wfState.loadErrorBlocking = false;
    scheduleValidate();
    renderInspector();
  });

  const templateSel = $("wfTemplateSel");
  templateSel.addEventListener("change", () => {
    const id = templateSel.value;
    templateSel.value = "";
    if (id) void loadTemplate(id);
  });

  // Graph area: node click (select / wire target), wire click (select edge).
  $("wfGraphArea").addEventListener("click", (/** @type {any} */ e) => {
    if (e.target.closest("#wfGraphControls, #wfRunStatus")) return;
    if (wfState.graphSuppressClick) {
      wfState.graphSuppressClick = false;
      return;
    }
    const nodeEl = e.target.closest(".wf-node[data-node]");
    if (nodeEl) {
      const id = nodeEl.dataset.node;
      if (wfState.wiringFrom && wfState.wiringFrom !== id) {
        const src = wfState.wiringFrom;
        wfState.wiringFrom = null;
        addEdge(src, id);
        return;
      }
      if (id === undefined) return;
      wfState.selectedNode = id;
      wfState.selectedEdge = null;
      renderGraphSelection();
      renderInspector();
      return;
    }
    const wireEl = e.target.closest("path[data-edge]");
    if (wireEl) {
      wfState.selectedEdge = Number(wireEl.dataset.edge);
      wfState.selectedNode = null;
      renderGraphSelection();
      renderInspector();
      return;
    }
    // Click on empty graph area: clear selection.
    if (!e.target.closest(".wf-node")) {
      wfState.selectedNode = null;
      wfState.selectedEdge = null;
      wfState.wiringFrom = null;
      renderGraphSelection();
      renderInspector();
    }
  });

  // Inspector (delegated — it re-renders on every change).
  const insp = $("wfInspector");
  insp.addEventListener("input", (/** @type {any} */ e) => {
    const t = e.target;
    if (t.dataset.field !== undefined) onFieldInput(t);
    // Case labels commit on change (below), not input: re-rendering on
    // every keystroke would replace the input and lose focus. Case values
    // still live-sync without a re-render.
    if (t.dataset.caseval !== undefined) onCaseInput(t);
    // Arg-key renames do NOT flow through `input` — the re-key re-renders
    // the row, which would replace the field being typed into. They commit
    // on `change` (blur / Enter) in onArgKeyChange below.
    if (t.dataset.argdefault !== undefined || t.dataset.argdesc !== undefined)
      onArgInput(t);
  });
  insp.addEventListener("change", (/** @type {any} */ e) => {
    const t = e.target;
    if (
      t.dataset.field !== undefined &&
      (t.type === "checkbox" || t.tagName === "SELECT")
    )
      onFieldInput(t);
    if (
      (t.dataset.caseop !== undefined && t.tagName === "SELECT") ||
      t.dataset.casekey !== undefined ||
      t.dataset.caseval !== undefined
    )
      onCaseInput(t);
    // Arg-key rename commits here: onArgKeyChange re-keys + re-renders,
    // then the commit below is what puts it in the undo history.
    if (t.dataset.argkey !== undefined) onArgKeyChange(t);
    if (t.dataset.argreq !== undefined) onArgInput(t);
    // Text fields sync the live doc on `input` (no history) — the
    // `change` event (blur / Enter) is the commit point for undo/redo.
    commitHistory();
  });
  insp.addEventListener("click", (/** @type {any} */ e) => {
    const chip = e.target.closest("button.wf-chip[data-ref]");
    if (chip) {
      insertRef(chip.dataset.ref);
      return;
    }
    const snip = e.target.closest("button.wf-chip[data-snippet]");
    if (snip) {
      insertSnippet(snip.dataset.snippet);
      return;
    }
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "addnode") addNode(btn.dataset.type);
    else if (act === "delnode") deleteNode(btn.dataset.del);
    else if (act === "addcase") addCase();
    else if (act === "delcase") deleteCase(btn.dataset.case);
    else if (act === "deledge") deleteEdge(wfState.selectedEdge);
    else if (act === "wire") {
      wfState.wiringFrom = wfState.selectedNode;
      renderGraphSelection();
      renderInspector();
    } else if (act === "wiring") {
      wfState.wiringFrom = null;
      renderGraphSelection();
      renderInspector();
    } else if (act === "rename") {
      const inp = $("wfRenameInput");
      if (inp) renameNode(wfState.selectedNode, inp.value);
    } else if (act === "addarg") {
      wfState.doc.args = wfState.doc.args || {};
      let k = "arg";
      let i = 2;
      while (wfState.doc.args[k]) k = `arg${i++}`;
      wfState.doc.args[k] = { type: "string", required: false };
      afterChange();
    } else if (act === "delarg") {
      delete wfState.doc.args[btn.dataset.arg];
      afterChange();
    }
  });

  // Esc: cancel wiring (or deselect). Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z
  // (or Ctrl/Cmd+Y) redo.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (wfState.wiringFrom) {
        wfState.wiringFrom = null;
        renderGraphSelection();
        renderInspector();
      }
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      if (e.shiftKey) redoHistory();
      else undoHistory();
    } else if (mod && !e.shiftKey && (e.key === "y" || e.key === "Y")) {
      e.preventDefault();
      redoHistory();
    }
  });

  // Wires follow the nodes on resize (positions come from bounding boxes).
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let rzT;
  window.addEventListener("resize", () => {
    clearTimeout(rzT);
    rzT = setTimeout(drawWires, 100);
  });
}

function onFieldInput(/** @type {any} */ t) {
  if (wfState.selectedNode) {
    const def = wfState.doc.nodes[wfState.selectedNode];
    if (def) {
      const f = t.dataset.field;
      if (f === "trim" || f === "dropEmpty") def[f] = t.checked;
      else if (f === "ifOp") {
        // Moves the predicate value between operator keys and re-renders.
        setIfOp(wfState.selectedNode, t.value);
        return;
      } else if (f === "limit") {
        // (edge field — handled below)
      } else if (f === "action") {
        def.action = t.value;
        // Switch between notify / write_file / plan_phase inspectors now;
        // otherwise the old variant's fields remain visible until blur.
        renderInspector();
        scheduleValidate();
        return;
      } else def[f] = t.value;
      scheduleValidate();
    }
    return;
  }
  if (wfState.selectedEdge !== null && wfState.selectedEdge !== undefined) {
    const e = (wfState.doc.edges || [])[wfState.selectedEdge];
    if (!e) return;
    const f = t.dataset.field;
    if (f === "kind") {
      e.kind = t.value === "map" ? "map" : "normal";
      if (e.kind !== "map") delete e.limit;
      renderInspector();
    } else if (f === "label") {
      const v = String(t.value || "").trim();
      if (v) e.label = v;
      else delete e.label;
    } else if (f === "limit") {
      const n = parseInt(t.value, 10);
      if (Number.isInteger(n) && n >= 1) e.limit = n;
      else delete e.limit;
    }
    scheduleValidate();
  }
}

function onArgInput(/** @type {any} */ t) {
  wfState.doc.args = wfState.doc.args || {};
  if (t.dataset.argdefault !== undefined) {
    const k = t.dataset.argdefault;
    const v = wfState.doc.args[k];
    if (v) {
      if (t.value) v.default = t.value;
      else delete v.default;
    }
  } else if (t.dataset.argdesc !== undefined) {
    const k = t.dataset.argdesc;
    const v = wfState.doc.args[k];
    if (v) {
      if (t.value.trim()) v.description = t.value.trim();
      else delete v.description;
    }
  } else if (t.dataset.argreq !== undefined) {
    const k = t.dataset.argreq;
    const v = wfState.doc.args[k];
    if (v) v.required = t.checked;
  }
  scheduleValidate();
}

/** Arg-key rename, committed on `change` (blur / Enter). The re-key happens
 *  exactly once per commit, never per keystroke: a live re-render would
 *  replace the input being typed into and break renames past one character
 *  (while typing, the doc intentionally still holds the old key — the row's
 *  default/desc fields keep targeting it until this commit). No
 *  commitHistory() here — the delegated `change` listener commits right
 *  after this hook, so the re-key lands in the undo history at the commit
 *  point. */
function onArgKeyChange(/** @type {any} */ t) {
  wfState.doc.args = wfState.doc.args || {};
  const oldKey = t.dataset.argkey;
  const newKey = (t.value || "").trim();
  if (newKey && newKey !== oldKey) {
    // Same semantics as the old per-keystroke re-key: move the def (creating
    // a bare one if absent); collisions overwrite (no extra validation — the
    // shared validator remains the source of truth).
    const v = wfState.doc.args[oldKey];
    delete wfState.doc.args[oldKey];
    wfState.doc.args[newKey] = v || { type: "string", required: false };
    rewriteTemplateFields(
      wfState.doc.nodes,
      `args.${oldKey}`,
      `args.${newKey}`,
    );
  } else {
    t.value = oldKey; // blank or unchanged → snap back
  }
  renderInspector();
  scheduleValidate();
}

/** Insert a {{ref}} chip at the cursor of the focused template field
 *  (subagent task / gate prompt — the two data-field textareas the chips
 *  appear next to). Falls back to appending when no textarea is focused. */
function insertRef(/** @type {any} */ ref) {
  // `ref` is the FULL {{token}} from data-ref (chipHtml stores the braced
  // token) — insert it verbatim, no re-wrapping.
  const text = ref;
  const ta =
    document.activeElement instanceof HTMLTextAreaElement
      ? document.activeElement
      : $("wfInspector").querySelector("textarea[data-field]");
  if (!ta) return;
  const s = ta.selectionStart ?? ta.value.length;
  const epos = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(epos);
  const pos = s + text.length;
  ta.focus();
  ta.setSelectionRange(pos, pos);
  onFieldInput(ta);
}

/** Insert a pre-defined code snippet (workflow.templates → snippets) into
 *  the focused code textarea (replaces the selection). */
function insertSnippet(/** @type {any} */ id) {
  const snip = (wfState.snippets || []).find((s) => (s.id || s.name) === id);
  if (!snip) return;
  const ta =
    document.activeElement instanceof HTMLTextAreaElement
      ? document.activeElement
      : $("wfInspector").querySelector("textarea[data-field='code']");
  if (!ta) return;
  const code = snip.code || snip.snippet || "";
  const s = ta.selectionStart ?? ta.value.length;
  const epos = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + code + ta.value.slice(epos);
  const pos = s + code.length;
  ta.focus();
  ta.setSelectionRange(pos, pos);
  onFieldInput(ta);
}

// ── boot ──────────────────────────────────────────────────────────────────
async function boot() {
  const params = new URLSearchParams(window.location.search);
  wfState.dir = params.get("dir") || "";
  wfState.name = params.get("name") || "";
  $("wfDirInput").value = wfState.dir;
  $("wfNameInput").value = wfState.name;
  if (!wfState.dir) {
    $("wfValidateStatus").textContent =
      "no dir — open the editor from the dashboard (a dir is required)";
    $("wfValidateStatus").className = "wf-muted err";
    return;
  }
  wireEvents();

  const [agentsRes, templatesRes] = await Promise.all([
    postOp({ op: "workflow.agents", cwd: wfState.dir }),
    postOp({ op: "workflow.templates" }),
  ]);
  wfState.agents = agentsRes.ok ? agentsRes.agents || [] : [];
  if (templatesRes.ok) {
    const tpl = templatesRes.templates || {};
    wfState.snippets = templatesRes.snippets || [];
    const sel = $("wfTemplateSel");
    for (const id of Object.keys(tpl)) {
      const o = document.createElement("option");
      o.value = id;
      o.textContent = id;
      sel.appendChild(o);
    }
  }

  wfState.loadError = "";
  wfState.loadErrorBlocking = false;
  if (wfState.name) {
    const res = await postOp({
      op: "workflow.get",
      cwd: wfState.dir,
      name: wfState.name,
    });
    if (!res.ok) {
      wfState.loadError =
        res.error || `could not open workflow "${wfState.name}"`;
      wfState.loadErrorBlocking = true;
      const el = $("wfValidateStatus");
      el.textContent = wfState.loadError;
      el.className = "wf-muted err";
    } else if (res.workflow) {
      wfState.doc = res.workflow;
      wfState.doc.nodes = wfState.doc.nodes || {};
      wfState.doc.edges = wfState.doc.edges || [];
      wfState.doc.args = wfState.doc.args || {};
      wfState.scope = res.scope || "project";
      updateScopeNote();
    } else {
      wfState.loadError = `workflow "${wfState.name}" was not found or is malformed`;
      wfState.loadErrorBlocking = false;
      const el = $("wfValidateStatus");
      el.textContent = wfState.loadError;
      el.className = "wf-muted err";
    }
  }
  wfState.history = typeof WfHistory === "function" ? new WfHistory() : null;
  if (wfState.history) wfState.history.reset(wfState.doc);
  updateHistoryButtons();
  wfState.loaded = true;
  renderGraph();
  renderInspector();
  if (wfState.loadError) updateRunButton();
  else void doValidate(true);
}

boot();

// Test hooks (same pattern as app.js: the harness evals this classic
// script with new Function(src)(), so expose the pure helper on window).
window.__wf = {
  state: wfState,
  layoutGraph,
  autoLayoutGraph,
  zoomGraph,
  runWorkflowFromEditor,
  saveWorkflowDoc,
  doValidate,
  pollEditorRun,
  updateRunButton,
  workflowSnapshot,
  // The editor's esc (lazy: window.esc when the module has loaded,
  // fallbackEsc otherwise) — the differential parity test in
  // workflow.test.ts drives BOTH arms through this.
  esc: wfEsc,
  // The doc-mutation entry points — workflow-parity.test.ts drives the
  // web model through these and asserts it converges to the same doc
  // the TUI model (workflow-editor-model.js) produces for the same
  // operation sequence.
  ops: {
    addNode,
    deleteNode,
    renameNode,
    addEdge,
    deleteEdge,
    addCase,
    deleteCase,
    onFieldInput,
    onCaseInput,
    onArgInput,
    onArgKeyChange,
  },
};
