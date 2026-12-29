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
const fallbackEsc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
const esc = (s) =>
  typeof window.esc === "function" ? window.esc(s) : fallbackEsc(s);

let wfAuthPromptOpen = false;

function showWorkflowAuthPrompt(message) {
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
    let status = 0;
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

function postOp(op) {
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
const state = {
  dir: "", // storage cwd (from ?dir=; allowlist-verified by the server)
  name: "", // workflow name (editable in the bar)
  scope: "", // "" | "project" | "global" | "bundled" — loaded doc source
  doc: { nodes: {}, edges: [], args: {} },
  agents: [], // workflow.agents catalog (subagent inspector select)
  snippets: [], // workflow.templates → code-snippet palette
  selectedNode: null, // node id
  selectedEdge: null, // index into doc.edges
  wiringFrom: null, // click-to-wire: source node id (next node click = target)
  validateTimer: null,
  validateSeq: 0,
  validatePending: false,
  validatePromise: null,
  savePending: false,
  saveSeq: 0,
  runPending: false,
  runToken: 0,
  runStopped: false,
  runPollInFlight: null,
  runPollToken: null,
  runPollChild: null,
  runPollSeq: 0,
  loadError: "",
  loadErrorBlocking: false,
  history: null, // WfHistory snapshot stack (undo/redo)
  // Transient canvas state. Node positions and pan/zoom deliberately live
  // outside doc: they are view state and are never serialized by
  // currentDoc()/workflow.save.
  positions: Object.create(null),
  graphView: { x: 0, y: 0, scale: 1 },
  graphDrag: null,
  graphDragFrame: null,
  graphSuppressClick: false,
  graphElements: new Map(),
  graphMeasurements: new Map(),
  graphWireElements: new Map(),
  graphCanvasSize: null,
  editRevision: 0,
  graphRevision: 0,
  graphAutoPositions: null,
  graphAutoRevision: -1,
  runTimer: null,
  runChild: null,
  loaded: false,
};

function currentDoc() {
  const d = state.doc || {};
  const doc = { ...d };
  // Canvas geometry is view state, never workflow content. Drop a stale
  // positions field even when an older/hand-edited file contains one.
  delete doc.positions;
  return {
    // Preserve extension/unknown top-level fields loaded from disk. The
    // editor intentionally knows only the core workflow shape; dropping
    // unrecognised fields here would make every save destructive.
    ...doc,
    name: state.name,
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
function graphSafeString(value) {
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
 * @param {{nodes?: object, edges?: Array}} doc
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
  const preds = new Map(ids.map((id) => [id, []]));
  const succs = new Map(ids.map((id) => [id, []]));
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  for (const edge of edges) {
    if (!edge || typeof edge !== "object") continue;
    const from = graphSafeString(edge.from);
    const to = graphSafeString(edge.to);
    if (known.has(from) && known.has(to)) {
      preds.get(to).push(from);
      succs.get(from).push(to);
    }
  }
  const remaining = new Map(ids.map((id) => [id, preds.get(id).length]));
  const depth = new Map();
  const queue = ids.filter((id) => remaining.get(id) === 0);
  const queued = new Set(queue);
  for (const id of queue) depth.set(id, 0);
  const topo = [];
  const processed = new Set();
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
  const topoPos = new Map(topo.map((id, i) => [id, i]));
  const byDepth = new Map();
  for (const id of ids) {
    const d = processed.has(id) ? (depth.get(id) ?? 0) : strandedDepth;
    const column = byDepth.get(d) || [];
    column.push(id);
    byDepth.set(d, column);
  }
  return [...byDepth.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([d, column]) => {
      column.sort((a, b) => {
        const ap = topoPos.has(a) ? topoPos.get(a) : Number.MAX_SAFE_INTEGER;
        const bp = topoPos.has(b) ? topoPos.get(b) : Number.MAX_SAFE_INTEGER;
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
    state.graphAutoPositions &&
    state.graphAutoRevision === state.graphRevision
  ) {
    return state.graphAutoPositions;
  }
  const positions = Object.create(null);
  for (const col of layoutGraph(state.doc)) {
    col.nodes.forEach((id, row) => {
      positions[id] = {
        x: GRAPH_MARGIN + col.depth * GRAPH_COL_GAP,
        y: GRAPH_MARGIN + row * GRAPH_ROW_GAP,
      };
    });
  }
  state.graphAutoPositions = positions;
  state.graphAutoRevision = state.graphRevision;
  return positions;
}

function ensureGraphPositions() {
  const nodes = (state.doc && state.doc.nodes) || {};
  const ids = Object.keys(nodes);
  const next = Object.create(null);
  let automatic = null;
  for (const id of ids) {
    const old = state.positions[id];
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
  state.positions = next;
  return next;
}

function applyGraphView() {
  const canvas = $("wfGraphCanvas");
  const view = state.graphView;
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
  state.graphAutoPositions = null;
  state.graphAutoRevision = -1;
  const automatic = automaticGraphPositions();
  state.positions = Object.create(null);
  for (const id of Object.keys(automatic)) {
    state.positions[id] = { x: automatic[id].x, y: automatic[id].y };
  }
  state.graphView = { x: 0, y: 0, scale: 1 };
  renderGraph();
}

function sizeGraphCanvas() {
  let maxX = 0;
  let maxY = 0;
  for (const id of Object.keys(state.positions)) {
    const p = state.positions[id];
    if (!p) continue;
    const el = state.graphElements.get(id);
    let h = state.graphMeasurements.get(id);
    if (h === undefined) {
      // Cache the real anchor height once per render; drag frames and wire
      // drawing then reuse it instead of forcing layout on every pointer move.
      const measured = el ? el.offsetHeight : 0;
      h = measured || GRAPH_NODE_H;
      state.graphMeasurements.set(id, h);
    }
    maxX = Math.max(maxX, p.x + GRAPH_NODE_W);
    maxY = Math.max(maxY, p.y + h);
  }
  const width = Math.max(1200, maxX + GRAPH_MARGIN * 2);
  const height = Math.max(800, maxY + GRAPH_MARGIN * 2);
  const sizeKey = `${width}x${height}`;
  if (state.graphCanvasSize === sizeKey) return;
  state.graphCanvasSize = sizeKey;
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
  const ids = Object.keys((state.doc && state.doc.nodes) || {});
  // Build nodes through DOM APIs rather than an HTML attribute string. HTML
  // parsing normalizes CR/CRLF and replaces NUL, which would make two distinct
  // ids collapse to the same dataset key.
  const fragment = document.createDocumentFragment();
  for (const id of ids) {
    const def = state.doc.nodes[id] || {};
    const el = document.createElement("div");
    el.className =
      "wf-node" +
      (state.selectedNode === id ? " selected" : "") +
      (state.wiringFrom === id ? " wire-mode" : "");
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
  state.graphElements = new Map();
  state.graphMeasurements = new Map();
  for (const el of cols.querySelectorAll(".wf-node[data-node]")) {
    if (el.dataset.node !== undefined)
      state.graphElements.set(el.dataset.node, el);
  }
  // Set geometry through CSSOM rather than inline style attributes so the
  // editor remains compatible with the strict style-src 'self' CSP.
  for (const id of ids) {
    const el = state.graphElements.get(id);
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
  for (const [id, el] of state.graphElements) {
    el.classList.toggle("selected", state.selectedNode === id);
    el.classList.toggle("wire-mode", state.wiringFrom === id);
  }
  updateWireSelection();
}

function updateWireSelection() {
  for (const [edge, record] of state.graphWireElements || []) {
    record.path.classList.toggle("wire-active", state.selectedEdge === edge);
  }
}

function graphNodePoint(id, source) {
  const key = graphSafeString(id);
  const p = state.positions[key];
  if (!p) return null;
  const el = state.graphElements.get(key);
  let h = state.graphMeasurements.get(key);
  if (h === undefined) {
    // jsdom (and nodes whose contents have not laid out yet) has no offset
    // height. The fallback is also a stable wire anchor during a drag.
    const measured = el ? el.offsetHeight : 0;
    h = measured || GRAPH_NODE_H;
    state.graphMeasurements.set(key, h);
  }
  return source
    ? { x: p.x + GRAPH_NODE_W, y: p.y + h / 2 }
    : { x: p.x, y: p.y + h / 2 };
}

function setSvgAttr(el, name, value) {
  const next = String(value);
  if (el.getAttribute(name) !== next) el.setAttribute(name, next);
}

function drawWires() {
  const svg = $("wfWires");
  if (!svg) return;
  if (!state.graphWireElements) state.graphWireElements = new Map();
  const edges = Array.isArray(state.doc.edges) ? state.doc.edges : [];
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
    const srcDef = (state.doc.nodes || {})[from];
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
        (state.selectedEdge === i ? " wire-active" : "") +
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
    let record = state.graphWireElements.get(i);
    if (!record) {
      const path = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "path",
      );
      path.setAttribute("data-edge", String(i));
      svg.append(path);
      record = { path, label: null };
      state.graphWireElements.set(i, record);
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
  for (const [i, record] of state.graphWireElements) {
    if (desiredIndices.has(i)) continue;
    record.path.remove();
    record.label?.remove();
    state.graphWireElements.delete(i);
  }
}

// ── inspector ─────────────────────────────────────────────────────────────
/** The node ids this node can reference in a template: its wired normal
 *  inputs (any source node id) — the runner only resolves {{id}} for wired
 *  inputs, so chips are exactly the incoming-edge sources. */
function inputNodeIds(nodeId) {
  const out = new Set();
  for (const e of state.doc.edges || []) {
    if (e && e.to === nodeId) out.add(e.from);
  }
  return [...out];
}

function hasMapInput(nodeId) {
  return (state.doc.edges || []).some(
    (e) => e && e.to === nodeId && e.kind === "map",
  );
}

/** {{ref}} chips for a template field (subagent task / gate prompt). */
function refChips(nodeId) {
  const chips = [];
  for (const [name] of Object.entries(state.doc.args || {}))
    chips.push({ ref: `args.${name}`, label: `args.${name}`, cls: "arg" });
  for (const id of inputNodeIds(nodeId))
    chips.push({ ref: id, label: id, cls: "node" });
  if (hasMapInput(nodeId))
    for (const r of ["item", "index", "count"])
      chips.push({ ref: r, label: r, cls: "map" });
  return chips;
}

function chipHtml(chips) {
  if (!chips.length) return "";
  return (
    '<div class="wf-chips" data-chips>' +
    chips
      .map(
        (c) =>
          `<button type="button" class="wf-chip" data-ref="{{${esc(c.ref)}}}" title="insert {{${esc(c.ref)}}}">{{${esc(c.ref)}}}</button>`,
      )
      .join("") +
    "</div>"
  );
}

function agentOptions(selected) {
  const opts = ['<option value="">(choose…)</option>'];
  for (const a of state.agents) {
    const sel = a.name === selected ? " selected" : "";
    opts.push(`<option value="${esc(a.name)}"${sel}>${esc(a.name)}</option>`);
  }
  return opts.join("");
}

function nodeInspector(id) {
  const def = state.doc.nodes[id] || {};
  const t = def.type;
  let fields = "";
  if (t === "subagent") {
    fields = `
      <label>Agent</label>
      <select data-field="agent">${agentOptions(def.agent || "")}</select>
      <label>Prompt ({{ref}} chips insert at the cursor)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="task" rows="7" placeholder="e.g. Summarize: {{upstream}}">${esc(def.task || "")}</textarea>
      <label>Model override (optional)</label>
      <input type="text" data-field="model" value="${esc(def.model || "")}" placeholder="default" />
      <label>Thinking override (optional)</label>
      <input type="text" data-field="thinking" value="${esc(def.thinking || "")}" placeholder="default (off|minimal|low|medium|high)" />`;
  } else if (t === "code") {
    fields = `
      <label>Code (receives <code>input</code> = upstream value; returns a string or string[])</label>
      <div class="wf-chips" data-snippets>
        ${state.snippets
          .map(
            (s) =>
              `<button type="button" class="wf-chip" data-snippet="${esc(s.id || s.name || "")}" title="${esc(s.description || s.name || "")}">${esc(s.label || s.name || s.id || "snippet")}</button>`,
          )
          .join("")}
      </div>
      <textarea data-field="code" rows="10" spellcheck="false" placeholder="(ctx) => ctx.inputs.someNode" aria-label="code node body">${esc(def.code || "")}</textarea>`;
  } else if (t === "split") {
    const inc = inputNodeIds(id);
    fields = `
      <label>Input node (single normal input)</label>
      <select data-field="input">${['<option value="">(wire one…)</option>'].concat(inc.map((n) => `<option value="${esc(n)}"${n === def.input ? " selected" : ""}>${esc(n)}</option>`)).join("")}</select>
      <label>Delimiter (empty string = split on whitespace)</label>
      <input type="text" data-field="delimiter" value="${esc(def.delimiter === undefined ? "-" : def.delimiter)}" />
      <label><input type="checkbox" data-field="trim" ${def.trim ? "checked" : ""} /> trim pieces</label>
      <label><input type="checkbox" data-field="dropEmpty" ${def.dropEmpty ? "checked" : ""} /> drop empty pieces</label>`;
  } else if (t === "join") {
    const inc = inputNodeIds(id);
    fields = `
      <label>Input node (single normal input)</label>
      <select data-field="input">${['<option value="">(wire one…)</option>'].concat(inc.map((n) => `<option value="${esc(n)}"${n === def.input ? " selected" : ""}>${esc(n)}</option>`)).join("")}</select>
      <label>Delimiter (empty string = newline)</label>
      <input type="text" data-field="delimiter" value="${esc(def.delimiter === undefined ? "\n" : def.delimiter)}" />`;
  } else if (t === "gate") {
    fields = `
      <label>Prompt (shown to the user together with the gated value — one outgoing edge, the approve path)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="prompt" rows="4" placeholder="Approve this?">${esc(def.prompt || "")}</textarea>`;
  } else if (t === "if") {
    const op = ifOpOf(def);
    const opOpts = [["", "(truthiness: non-empty)"]]
      .concat(IF_OPS.map((o) => [o, o]))
      .map(
        ([v, label]) =>
          `<option value="${esc(v)}"${v === op ? " selected" : ""}>${esc(label)}</option>`,
      )
      .join("");
    fields = `
      <label>Value to test ({{ref}} chip; evaluated at run time)</label>
      ${chipHtml(refChips(id))}
      <textarea data-field="input" rows="2" placeholder="e.g. {{status}}">${esc(def.input || "")}</textarea>
      <label>Predicate (no predicate = test non-empty)</label>
      <select data-field="ifOp">${opOpts}</select>
      ${
        op === ""
          ? ""
          : `<label>Compare against</label>
             <input type="text" data-field="${esc(op)}" value="${esc(def[op] || "")}" spellcheck="false" />`
      }
      <div class="wf-muted">wire two edges out of this node, labelled <code>true</code> and <code>false</code></div>`;
  } else if (t === "action") {
    const kind = def.action || "notify";
    const kindOpts = ACTION_KINDS.map(
      (a) =>
        `<option value="${esc(a)}"${a === kind ? " selected" : ""}>${esc(a)}</option>`,
    ).join("");
    const body =
      kind === "notify"
        ? `<label>Message ({{ref}} chips)</label>
           ${chipHtml(refChips(id))}
           <textarea data-field="message" rows="3" placeholder="Review is done: {{reviewer}}">${esc(def.message || "")}</textarea>`
        : kind === "write_file"
          ? `<label>Path (literal — NOT a template; relative to the working directory, or ~)</label>
             <input type="text" data-field="path" value="${esc(def.path || "")}" spellcheck="false" placeholder="plans/report.md" />
             <label>Content ({{ref}} chips)</label>
             ${chipHtml(refChips(id))}
             <textarea data-field="content" rows="8" spellcheck="false" placeholder="# Report\n\n{{writer}}">${esc(def.content || "")}</textarea>`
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
      <textarea data-field="input" rows="2" placeholder="e.g. {{status}}">${esc(def.input || "")}</textarea>
      <label>Cases — evaluated in order, first match wins (label = the outgoing edge's label)</label>
      ${caseRowsHtml(def)}`;
  } else {
    fields = '<div class="wf-muted">unknown node type</div>';
  }
  const outCount = (state.doc.edges || []).filter(
    (e) => e && e.from === id,
  ).length;
  return `
    <h3>Node: ${esc(id)} <span class="wf-muted">(${esc(t)})</span></h3>
    ${fields}
    <label>Rename node id</label>
    <input type="text" id="wfRenameInput" value="${esc(id)}" spellcheck="false" />
    <div class="wf-actions">
      ${
        state.wiringFrom === id
          ? '<button type="button" data-act="wiring" class="wire-mode">wiring… (click a target node, Esc cancels)</button>'
          : '<button type="button" data-act="wire">Start wiring →</button>'
      }
      <button type="button" data-act="rename">Rename</button>
      <button type="button" data-act="delnode" data-del="${esc(id)}">Delete</button>
    </div>
    <div class="wf-muted" style="margin-top:8px">${outCount} outgoing edge(s) · ${inputNodeIds(id).length} incoming</div>`;
}

function edgeInspector(idx) {
  const e = (state.doc.edges || [])[idx] || {};
  const src = state.doc.nodes[e.from];
  const isSwitch = !!src && src.type === "switch";
  const isIf = !!src && src.type === "if";
  const kindOpts = `
    <option value="normal"${e.kind !== "map" ? " selected" : ""}>normal</option>
    <option value="map"${e.kind === "map" ? " selected" : ""}>map (fan-out)</option>`;
  return `
    <h3>Edge: ${esc(e.from || "?")} → ${esc(e.to || "?")}</h3>
    <label>Kind</label>
    <select data-field="kind">${kindOpts}</select>
    ${
      isSwitch
        ? `<label>Case label (the case that takes this edge; must be a case label of the switch)</label>
           <input type="text" data-field="label" value="${esc(e.label || "")}" spellcheck="false" />`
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
        ? `<label>Fan-out limit (optional, ≤ maxFanOut)</label><input type="number" min="1" data-field="limit" value="${esc(e.limit ?? "")}" placeholder="none" />"`
        : ""
    }
    <div class="wf-actions">
      <button type="button" data-act="deledge">Delete edge</button>
    </div>
    <div class="wf-muted" style="margin-top:8px">map edges fan out one invocation per item (split/code source); a node takes at most one map input.</div>`;
}

function workflowInspector() {
  const args = state.doc.args || {};
  const argRows = Object.entries(args)
    .map(([k, v]) => {
      const def = v && typeof v === "object" ? v : {};
      return `<div class="wf-arg-row">
        <input type="text" data-argkey="${esc(k)}" value="${esc(k)}" spellcheck="false" />
        <input type="text" data-argdefault="${esc(k)}" value="${esc(def.default || "")}" placeholder="default (optional)" />
        <input type="text" data-argdesc="${esc(k)}" value="${esc(def.description || "")}" placeholder="description (optional)" />
        <label class="wf-inline"><input type="checkbox" data-argreq="${esc(k)}" ${def.required ? "checked" : ""} /> required</label>
        <button type="button" data-act="delarg" data-arg="${esc(k)}" title="remove arg">×</button>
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
    <h3>Workflow ${state.name ? "“" + esc(state.name) + "”" : "(unnamed)"}</h3>
    <div class="wf-muted" style="margin-bottom:8px">${esc(state.dir || "no dir")} — saves to project scope</div>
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
  if (state.selectedEdge !== null && state.selectedEdge !== undefined) {
    box.innerHTML = edgeInspector(state.selectedEdge);
  } else if (state.selectedNode) {
    box.innerHTML = nodeInspector(state.selectedNode);
  } else {
    box.innerHTML = workflowInspector();
  }
}

// ── graph mutations ───────────────────────────────────────────────────────
function hasNodeDef(nodes, id) {
  return Boolean(nodes && Object.prototype.hasOwnProperty.call(nodes, id));
}

function setNodeDef(nodes, id, def) {
  // defineProperty also handles the magic "__proto__" key as a real own
  // property instead of changing the nodes object's prototype.
  Object.defineProperty(nodes, id, {
    value: def,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function uniqueNodeId(type) {
  const ids = Object.keys(state.doc.nodes || {});
  if (!ids.includes(type)) return type;
  let i = 2;
  while (ids.includes(`${type}${i}`)) i++;
  return `${type}${i}`;
}

function addNode(type) {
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
  state.doc.nodes = state.doc.nodes || {};
  setNodeDef(state.doc.nodes, id, def);
  state.selectedNode = id;
  state.selectedEdge = null;
  afterChange();
}

function deleteNode(id) {
  if (!hasNodeDef(state.doc.nodes, id)) return;
  delete state.doc.nodes[id];
  delete state.positions[id];
  state.doc.edges = (
    Array.isArray(state.doc.edges) ? state.doc.edges : []
  ).filter((e) => !e || (e.from !== id && e.to !== id));
  if (state.selectedNode === id) state.selectedNode = null;
  if (state.wiringFrom === id) state.wiringFrom = null;
  state.selectedEdge = null;
  afterChange();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite one complete {{ref}}, preserving the author's whitespace. */
function rewriteTemplateReference(template, oldRef, newRef) {
  const re = new RegExp(`(\\{\\{\\s*)${escapeRegExp(oldRef)}(\\s*\\}\\})`, "g");
  return template.replace(
    re,
    (_match, prefix, suffix) => `${prefix}${newRef}${suffix}`,
  );
}

/** Rewrite refs only in fields the runner actually treats as templates. */
function rewriteTemplateFields(nodes, oldRef, newRef) {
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

function renameNode(oldId, newId) {
  if (!hasNodeDef(state.doc.nodes, oldId)) return;
  newId = String(newId || "").trim();
  if (!newId || newId === oldId) return;
  if (hasNodeDef(state.doc.nodes, newId)) {
    flash("node id already exists");
    return;
  }
  const doc = state.doc;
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
  if (state.positions[oldId]) {
    state.positions[newId] = state.positions[oldId];
    delete state.positions[oldId];
  }
  state.selectedNode = newId;
  afterChange();
}

function addEdge(from, to) {
  if (!from || !to || from === to) return;
  const edges = (state.doc.edges = Array.isArray(state.doc.edges)
    ? state.doc.edges
    : []);
  const src = state.doc.nodes[from];
  const isSwitch = !!src && src.type === "switch";
  // Labeled edges: wiring from a switch attaches the next UNWIRED case
  // label (cases live in the switch inspector; "default" when none).
  let label;
  if (isSwitch) {
    const branches = Array.isArray(src.cases)
      ? src.cases
          .filter((c) => c && typeof c.label === "string")
          .map((c) => c.label)
      : [];
    const used = new Map();
    for (const e of edges) {
      if (e.from !== from) continue;
      const l = typeof e.label === "string" && e.label ? e.label : "default";
      used.set(l, (used.get(l) ?? 0) + 1);
    }
    label =
      branches.find((b) => !(used.get(b) ?? 0)) ?? branches[0] ?? "default";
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
    state.doc.nodes[from] &&
    state.doc.nodes[from].type === "gate" &&
    edges.some((e) => e && e.from === from)
  ) {
    flash("gate nodes have exactly one outgoing edge");
    return;
  }
  edges.push(isBranch ? { from, to, label: labelKey } : { from, to });
  state.selectedEdge = edges.length - 1;
  state.selectedNode = null;
  afterChange();
}

function deleteEdge(idx) {
  const edges = Array.isArray(state.doc.edges) ? state.doc.edges : [];
  state.doc.edges = edges;
  if (idx < 0 || idx >= edges.length) return;
  edges.splice(idx, 1);
  state.selectedEdge = null;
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
function ifOpOf(def) {
  for (const op of IF_OPS) if (typeof def?.[op] === "string") return op;
  return "";
}

/**
 * Pick an `if` node's predicate operator: the current value MOVES to the new
 * operator (mirrors the TUI's setIfPredicateOp) and "" (truthiness) drops the
 * predicate entirely. Re-renders so the value field appears/disappears — the
 * def is NEVER re-keyed, so the inspector never re-renders mid-keystroke.
 */
function setIfOp(nodeId, op) {
  const def = (state.doc.nodes || {})[nodeId];
  if (!def || def.type !== "if") return;
  const prevOp = ifOpOf(def);
  const prevVal = prevOp === "" ? "" : String(def[prevOp] || "");
  for (const o of IF_OPS) delete def[o];
  if (op !== "") def[op] = prevVal;
  afterChange();
}

function caseOp(c) {
  if (c && c.default === true) return "default";
  for (const op of CASE_OPS) if (c && c[op] !== undefined) return op;
  return "equals";
}

/** Case rows for a switch node (label + operator + value per row). */
function caseRowsHtml(def) {
  const cases = Array.isArray(def && def.cases) ? def.cases : [];
  const rows = cases
    .map((c, i) => {
      const label =
        c && typeof c.label === "string" && c.label ? c.label : `case${i + 1}`;
      const op = caseOp(c);
      const val = op === "default" ? "" : c ? String(c[op] ?? "") : "";
      return `
        <div class="wf-branch-row">
          <input type="text" data-casekey="${esc(label)}" value="${esc(label)}" spellcheck="false" title="case label — matches the outgoing edge's label" />
          <select data-caseop="${esc(label)}" title="operator">
            ${CASE_OPS.map((o) => `<option value="${o}"${o === op ? " selected" : ""}>${o}</option>`).join("")}
            <option value="default"${op === "default" ? " selected" : ""}>default</option>
          </select>
          <input type="text" data-caseval="${esc(label)}" value="${esc(val)}" placeholder="${op === "matches" ? "regex" : "value"}" ${op === "default" ? "disabled" : ""} />
          <button type="button" data-act="delcase" data-case="${esc(label)}" title="remove case">×</button>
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
function onCaseInput(t) {
  const def = state.selectedNode ? state.doc.nodes[state.selectedNode] : null;
  if (!def || def.type !== "switch" || !Array.isArray(def.cases)) return;
  const key =
    t.dataset.casekey !== undefined
      ? t.dataset.casekey
      : t.dataset.caseop !== undefined
        ? t.dataset.caseop
        : t.dataset.caseval;
  const idx = def.cases.findIndex((c) => c && c.label === key);
  if (idx === -1) return;
  if (t.dataset.casekey !== undefined) {
    const c = def.cases[idx];
    const oldKey = c.label;
    const newKey = t.value.trim();
    if (newKey && newKey !== oldKey) {
      const clash = def.cases.some(
        (cc, j) => j !== idx && cc && cc.label === newKey,
      );
      if (clash) {
        t.value = oldKey;
      } else {
        c.label = newKey;
        // Relabel this switch's outgoing edges carrying the old label.
        for (const e of state.doc.edges || []) {
          if (e.from === state.selectedNode && e.label === oldKey)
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
    const nc = { label: c.label };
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
  const def = state.selectedNode ? state.doc.nodes[state.selectedNode] : null;
  if (!def || def.type !== "switch") return;
  if (!Array.isArray(def.cases)) def.cases = [];
  let i = def.cases.length + 1;
  while (def.cases.some((c) => c && c.label === `case${i}`)) i++;
  def.cases.push({ label: `case${i}`, equals: "" });
  renderInspector();
  scheduleValidate();
}

/** Remove a case from the selected switch node (outgoing edges keeping
 *  the removed label are flagged by the validator — re-point them). */
function deleteCase(label) {
  const def = state.selectedNode ? state.doc.nodes[state.selectedNode] : null;
  if (!def || def.type !== "switch" || !Array.isArray(def.cases)) return;
  def.cases = def.cases.filter((c) => !(c && c.label === label));
  renderInspector();
  scheduleValidate();
}

function afterChange() {
  if (state.loadError && !state.loadErrorBlocking) state.loadError = "";
  state.graphRevision += 1;
  state.graphAutoPositions = null;
  renderGraph();
  renderInspector();
  commitHistory();
  scheduleValidate();
}

// ── history (undo/redo — pure logic in wf-history.js) ───────────────────────
function commitHistory() {
  if (state.history && state.history.commit(state.doc)) {
    updateHistoryButtons();
  }
}

function resetHistory() {
  if (!state.history) return;
  state.history.reset(state.doc);
  updateHistoryButtons();
}

function clearStaleSelection() {
  if (state.selectedNode && !hasNodeDef(state.doc.nodes, state.selectedNode)) {
    state.selectedNode = null;
  }
  const edges = Array.isArray(state.doc.edges) ? state.doc.edges : [];
  if (
    state.selectedEdge !== null &&
    state.selectedEdge !== undefined &&
    !edges[state.selectedEdge]
  ) {
    state.selectedEdge = null;
  }
  if (state.wiringFrom && !hasNodeDef(state.doc.nodes, state.wiringFrom)) {
    state.wiringFrom = null;
  }
}

function undoHistory() {
  const h = state.history;
  if (!h || !h.canUndo) return;
  commitHistory(); // keep an in-flight field edit instead of losing it
  const doc = h.undo();
  if (doc === null) return;
  state.doc = doc;
  clearStaleSelection();
  updateHistoryButtons();
  afterChange();
}

function redoHistory() {
  const h = state.history;
  if (!h || !h.canRedo) return;
  const doc = h.redo();
  if (doc === null) return;
  state.doc = doc;
  clearStaleSelection();
  updateHistoryButtons();
  afterChange();
}

function updateHistoryButtons() {
  const u = $("wfUndoBtn");
  const r = $("wfRedoBtn");
  if (u) u.disabled = !(state.history && state.history.canUndo);
  if (r) r.disabled = !(state.history && state.history.canRedo);
}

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

// ── validation (shared validator, debounced) ──────────────────────────────
function updateRunButton() {
  const btn = $("wfRunBtn");
  if (btn) {
    btn.disabled = Boolean(
      !state.loaded ||
      state.runPending ||
      state.savePending ||
      state.validatePending ||
      state.validateTimer !== null ||
      state.loadError ||
      state.loadErrorBlocking,
    );
  }
  const save = $("wfSaveBtn");
  if (save) {
    save.disabled = Boolean(
      !state.loaded ||
      state.savePending ||
      state.runPending ||
      state.validatePending ||
      state.loadError ||
      state.loadErrorBlocking,
    );
  }
}

function scheduleValidate() {
  state.editRevision += 1;
  // Invalidate any response already in flight immediately; waiting for the
  // debounce timer to fire would leave a stale "valid" status visible.
  state.validateSeq += 1;
  clearTimeout(state.validateTimer);
  state.validateTimer = setTimeout(() => {
    state.validateTimer = null;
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
      dir: state.dir,
      name: state.name,
      doc: structuredClone(doc),
      editRevision: state.editRevision,
    };
  } catch {
    return {
      dir: state.dir,
      name: state.name,
      doc: JSON.parse(JSON.stringify(doc)),
      editRevision: state.editRevision,
    };
  }
}

async function doValidate(silent, snapshot = null) {
  clearTimeout(state.validateTimer);
  state.validateTimer = null;
  const target = snapshot || workflowSnapshot();
  const seq = ++state.validateSeq;
  state.validatePending = true;
  updateRunButton();
  try {
    const res = await postOp({
      op: "workflow.validate",
      doc: target.doc,
      ...(target.dir ? { cwd: target.dir } : {}),
    });
    if (seq !== state.validateSeq) return false; // a newer change superseded
    if (state.loadError) return Boolean(res.ok);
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
    if (seq === state.validateSeq && !silent && !state.loadError) {
      const el = $("wfValidateStatus");
      el.textContent = `invalid: ${err?.message || err}`;
      el.className = "err";
    }
    return false;
  } finally {
    if (seq === state.validateSeq) {
      state.validatePending = false;
      updateRunButton();
    }
  }
}

// ── save / load ───────────────────────────────────────────────────────────
async function saveWorkflowDoc(snapshot = null) {
  if (state.savePending || (state.runPending && !snapshot)) return false;
  clearTimeout(state.validateTimer);
  state.validateTimer = null;
  const target = snapshot || workflowSnapshot();
  const targetRevision = target.editRevision;
  const documentChanged = () =>
    targetRevision !== undefined && targetRevision !== state.editRevision;
  const showDocumentChanged = () => {
    if (saveSeq === state.saveSeq) {
      const el = $("wfValidateStatus");
      el.textContent = "document changed; save again";
      el.className = "err";
    }
  };
  const saveSeq = ++state.saveSeq;
  state.savePending = true;
  updateRunButton();
  try {
    const ok = await doValidate(true, target);
    if (!ok || saveSeq !== state.saveSeq) {
      if (saveSeq === state.saveSeq) {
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
    if (saveSeq !== state.saveSeq) return false;
    if (documentChanged()) {
      showDocumentChanged();
      return false;
    }
    const el = $("wfValidateStatus");
    if (res.ok) {
      if (!state.loadError) {
        el.textContent = `saved → ${res.path || "project scope"}`;
        el.className = "ok";
      }
      state.scope = "project";
      updateScopeNote();
      return true;
    }
    if (!state.loadError) {
      el.textContent = `save failed: ${res.error || "unknown error"}`;
      el.className = "err";
    }
    return false;
  } catch (err) {
    if (saveSeq === state.saveSeq && !state.loadError) {
      const el = $("wfValidateStatus");
      el.textContent = `save failed: ${err?.message || err}`;
      el.className = "err";
    }
    return false;
  } finally {
    if (saveSeq === state.saveSeq) {
      state.savePending = false;
      updateRunButton();
    }
  }
}

async function loadTemplate(id) {
  const res = await postOp({ op: "workflow.templates" });
  if (!res.ok) {
    flash(`templates failed: ${res.error || ""}`);
    return;
  }
  const t = (res.templates || {})[id];
  if (!t) return;
  state.doc = {
    ...t,
    name: state.name || t.name || "workflow",
  };
  state.doc.nodes = state.doc.nodes || {};
  state.doc.edges = state.doc.edges || [];
  state.doc.args = state.doc.args || {};
  state.positions = Object.create(null);
  state.graphView = { x: 0, y: 0, scale: 1 };
  state.selectedNode = null;
  state.selectedEdge = null;
  state.wiringFrom = null;
  resetHistory();
  afterChange();
}

function updateScopeNote() {
  const el = $("wfScopeNote");
  el.textContent =
    state.scope === "global" || state.scope === "bundled"
      ? `(loaded from ${state.scope} — Save creates a project override)${state.scope === "bundled" ? "; bundled is read-only" : ""}`
      : state.scope
        ? `(scope: ${state.scope})`
        : "";
}

// ── free-form drag / pan / zoom ──────────────────────────────────────────
function graphClientPoint(e) {
  return { x: e.clientX || 0, y: e.clientY || 0 };
}

function zoomGraph(nextScale, anchor) {
  const viewport = $("wfGraphViewport");
  const old = state.graphView;
  const scale = Math.max(0.35, Math.min(2.5, nextScale));
  const rect = anchor ? null : viewport?.getBoundingClientRect();
  const ax = anchor?.x ?? (rect ? rect.width / 2 : 0);
  const ay = anchor?.y ?? (rect ? rect.height / 2 : 0);
  // Keep the canvas point under the cursor stationary while zooming.
  state.graphView = {
    scale,
    x: ax - ((ax - old.x) / old.scale) * scale,
    y: ay - ((ay - old.y) / old.scale) * scale,
  };
  applyGraphView();
}

function beginGraphDrag(e) {
  if (e.button !== undefined && e.button !== 0) return;
  if (e.target.closest("button, #wfGraphControls, #wfRunStatus")) return;
  const node = e.target.closest(".wf-node[data-node]");
  const wire = e.target.closest("path[data-edge]");
  if (wire) return;
  const point = graphClientPoint(e);
  if (state.graphDragFrame !== null) {
    if (typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(state.graphDragFrame);
    }
    state.graphDragFrame = null;
  }
  if (node) {
    const id = node.dataset.node;
    const p = state.positions[id];
    if (!p) return;
    state.graphDrag = {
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
    state.graphDrag = {
      mode: "pan",
      startX: point.x,
      startY: point.y,
      currentX: point.x,
      currentY: point.y,
      originX: state.graphView.x,
      originY: state.graphView.y,
      moved: false,
    };
  }
}

function applyGraphDrag() {
  const drag = state.graphDrag;
  if (!drag) return;
  const dx = drag.currentX - drag.startX;
  const dy = drag.currentY - drag.startY;
  if (drag.mode === "node") {
    const p = state.positions[drag.id];
    if (!p) return;
    p.x = drag.originX + dx / state.graphView.scale;
    p.y = drag.originY + dy / state.graphView.scale;
    const el = state.graphElements.get(drag.id);
    if (el) {
      el.style.left = `${p.x}px`;
      el.style.top = `${p.y}px`;
    }
    sizeGraphCanvas();
    drawWires();
  } else {
    state.graphView.x = drag.originX + dx;
    state.graphView.y = drag.originY + dy;
    applyGraphView();
  }
}

function scheduleGraphDrag() {
  if (state.graphDragFrame !== null) return;
  const raf = window.requestAnimationFrame;
  if (typeof raf !== "function") {
    applyGraphDrag();
    return;
  }
  let callbackRan = false;
  const frame = raf(() => {
    callbackRan = true;
    state.graphDragFrame = null;
    applyGraphDrag();
  });
  // Some DOM shims invoke the callback synchronously and return undefined;
  // do not leave a bogus pending frame in that case.
  if (!callbackRan) state.graphDragFrame = frame ?? 0;
}

function moveGraphDrag(e) {
  const drag = state.graphDrag;
  if (!drag) return;
  const point = graphClientPoint(e);
  drag.currentX = point.x;
  drag.currentY = point.y;
  const dx = point.x - drag.startX;
  const dy = point.y - drag.startY;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
  drag.moved = true;
  state.graphSuppressClick = true;
  scheduleGraphDrag();
}

function endGraphDrag() {
  if (state.graphDragFrame !== null) {
    const frame = state.graphDragFrame;
    state.graphDragFrame = null;
    if (typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frame);
    }
    // Never lose the final pointer position when pointerup arrives before
    // the scheduled animation frame.
    applyGraphDrag();
  }
  state.graphDrag = null;
  // The click immediately following pointerup is suppressed; a later
  // ordinary click is not. The timeout also covers synthetic test events.
  if (state.graphSuppressClick) {
    setTimeout(() => {
      state.graphSuppressClick = false;
    }, 0);
  }
}

// ── editor run/status controls ───────────────────────────────────────────
function renderEditorRunStatus(run, childId) {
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

function editorRunCurrent(childId, token) {
  return (
    token === state.runToken && childId === state.runChild && !state.runStopped
  );
}

function scheduleEditorRunPoll(childId, token) {
  if (!editorRunCurrent(childId, token)) return;
  if (state.runTimer !== null) clearTimeout(state.runTimer);
  state.runTimer = setTimeout(() => {
    state.runTimer = null;
    void pollEditorRun(childId, token);
  }, 1000);
}

async function pollEditorRun(childId, token = state.runToken) {
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0) return;
  if (!editorRunCurrent(childId, token)) return;
  if (
    state.runPollInFlight &&
    state.runPollToken === token &&
    state.runPollChild === childId
  )
    return state.runPollInFlight;
  const pollSeq = ++state.runPollSeq;
  const promise = (async () => {
    try {
      const res = await postOp({ op: "workflow.status", child: childId });
      if (!editorRunCurrent(childId, token) || pollSeq !== state.runPollSeq)
        return;
      const closed =
        res.probe === "closed" ||
        res.closed === true ||
        res.exited === true ||
        res.childStatus === "dead" ||
        res.childStatus === "closed";
      if (!res.ok) {
        if (closed) {
          state.runStopped = true;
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
        state.runStopped = true;
        if (state.runTimer !== null) clearTimeout(state.runTimer);
        state.runTimer = null;
      }
    } catch {
      // A failed status request is transient; the finally schedules a retry.
    } finally {
      if (editorRunCurrent(childId, token)) {
        scheduleEditorRunPoll(childId, token);
      }
    }
  })();
  state.runPollInFlight = promise;
  state.runPollToken = token;
  state.runPollChild = childId;
  promise
    .finally(() => {
      if (state.runPollInFlight === promise) {
        state.runPollInFlight = null;
        state.runPollToken = null;
        state.runPollChild = null;
      }
    })
    .catch(() => {});
  return promise;
}

async function runWorkflowFromEditor() {
  if (state.runPending || state.savePending) return;
  if (!state.loaded || state.loadErrorBlocking) return;
  if (!state.dir || !state.name) {
    flash("choose a directory and workflow name first");
    return;
  }
  if (state.loadError) {
    const status = $("wfRunStatus");
    if (status) status.textContent = state.loadError;
    return;
  }
  const token = ++state.runToken;
  state.runPending = true;
  state.runStopped = false;
  state.runPollSeq += 1;
  state.runPollInFlight = null;
  state.runPollToken = null;
  state.runPollChild = null;
  if (state.runTimer !== null) clearTimeout(state.runTimer);
  state.runTimer = null;
  clearTimeout(state.validateTimer);
  state.validateTimer = null;
  updateRunButton();
  const status = $("wfRunStatus");
  if (status) status.textContent = "validating and saving…";
  try {
    const snapshot = workflowSnapshot();
    // Validate and save this exact snapshot before spawning. A second Run
    // click is guarded by runPending, and a newer token makes every old
    // completion harmless.
    const saved = await saveWorkflowDoc(snapshot);
    if (!saved || token !== state.runToken) return;
    const res = await postOp({
      op: "workflow.run",
      cwd: snapshot.dir,
      name: snapshot.name,
    });
    if (token !== state.runToken) return;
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
    state.runChild = childId;
    state.runStopped = false;
    renderEditorRunStatus({ runId: "starting", status: "running" }, childId);
    void pollEditorRun(childId, token);
  } catch (err) {
    if (token === state.runToken && status) {
      status.textContent = `run failed: ${err?.message || err}`;
    }
  } finally {
    if (token === state.runToken) {
      state.runPending = false;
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
    zoomGraph(state.graphView.scale * 1.2),
  );
  $("wfZoomOutBtn").addEventListener("click", () =>
    zoomGraph(state.graphView.scale / 1.2),
  );

  const viewport = $("wfGraphViewport");
  viewport.addEventListener("pointerdown", beginGraphDrag);
  viewport.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomGraph(state.graphView.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), {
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
    state.name = nameInput.value.trim();
    state.loadError = "";
    state.loadErrorBlocking = false;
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
  $("wfGraphArea").addEventListener("click", (e) => {
    if (e.target.closest("#wfGraphControls, #wfRunStatus")) return;
    if (state.graphSuppressClick) {
      state.graphSuppressClick = false;
      return;
    }
    const nodeEl = e.target.closest(".wf-node[data-node]");
    if (nodeEl) {
      const id = nodeEl.dataset.node;
      if (state.wiringFrom && state.wiringFrom !== id) {
        const src = state.wiringFrom;
        state.wiringFrom = null;
        addEdge(src, id);
        return;
      }
      if (id === undefined) return;
      state.selectedNode = id;
      state.selectedEdge = null;
      renderGraphSelection();
      renderInspector();
      return;
    }
    const wireEl = e.target.closest("path[data-edge]");
    if (wireEl) {
      state.selectedEdge = Number(wireEl.dataset.edge);
      state.selectedNode = null;
      renderGraphSelection();
      renderInspector();
      return;
    }
    // Click on empty graph area: clear selection.
    if (!e.target.closest(".wf-node")) {
      state.selectedNode = null;
      state.selectedEdge = null;
      state.wiringFrom = null;
      renderGraphSelection();
      renderInspector();
    }
  });

  // Inspector (delegated — it re-renders on every change).
  const insp = $("wfInspector");
  insp.addEventListener("input", (e) => {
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
  insp.addEventListener("change", (e) => {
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
  insp.addEventListener("click", (e) => {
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
    else if (act === "deledge") deleteEdge(state.selectedEdge);
    else if (act === "wire") {
      state.wiringFrom = state.selectedNode;
      renderGraphSelection();
      renderInspector();
    } else if (act === "wiring") {
      state.wiringFrom = null;
      renderGraphSelection();
      renderInspector();
    } else if (act === "rename") {
      const inp = $("wfRenameInput");
      if (inp) renameNode(state.selectedNode, inp.value);
    } else if (act === "addarg") {
      state.doc.args = state.doc.args || {};
      let k = "arg";
      let i = 2;
      while (state.doc.args[k]) k = `arg${i++}`;
      state.doc.args[k] = { type: "string", required: false };
      afterChange();
    } else if (act === "delarg") {
      delete state.doc.args[btn.dataset.arg];
      afterChange();
    }
  });

  // Esc: cancel wiring (or deselect). Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z
  // (or Ctrl/Cmd+Y) redo.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.wiringFrom) {
        state.wiringFrom = null;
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
  let rzT = null;
  window.addEventListener("resize", () => {
    clearTimeout(rzT);
    rzT = setTimeout(drawWires, 100);
  });
}

function onFieldInput(t) {
  if (state.selectedNode) {
    const def = state.doc.nodes[state.selectedNode];
    if (def) {
      const f = t.dataset.field;
      if (f === "trim" || f === "dropEmpty") def[f] = t.checked;
      else if (f === "ifOp") {
        // Moves the predicate value between operator keys and re-renders.
        setIfOp(state.selectedNode, t.value);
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
  if (state.selectedEdge !== null && state.selectedEdge !== undefined) {
    const e = (state.doc.edges || [])[state.selectedEdge];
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

function onArgInput(t) {
  state.doc.args = state.doc.args || {};
  if (t.dataset.argdefault !== undefined) {
    const k = t.dataset.argdefault;
    const v = state.doc.args[k];
    if (v) {
      if (t.value) v.default = t.value;
      else delete v.default;
    }
  } else if (t.dataset.argdesc !== undefined) {
    const k = t.dataset.argdesc;
    const v = state.doc.args[k];
    if (v) {
      if (t.value.trim()) v.description = t.value.trim();
      else delete v.description;
    }
  } else if (t.dataset.argreq !== undefined) {
    const k = t.dataset.argreq;
    const v = state.doc.args[k];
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
function onArgKeyChange(t) {
  state.doc.args = state.doc.args || {};
  const oldKey = t.dataset.argkey;
  const newKey = (t.value || "").trim();
  if (newKey && newKey !== oldKey) {
    // Same semantics as the old per-keystroke re-key: move the def (creating
    // a bare one if absent); collisions overwrite (no extra validation — the
    // shared validator remains the source of truth).
    const v = state.doc.args[oldKey];
    delete state.doc.args[oldKey];
    state.doc.args[newKey] = v || { type: "string", required: false };
    rewriteTemplateFields(state.doc.nodes, `args.${oldKey}`, `args.${newKey}`);
  } else {
    t.value = oldKey; // blank or unchanged → snap back
  }
  renderInspector();
  scheduleValidate();
}

/** Insert a {{ref}} chip at the cursor of the focused template field
 *  (subagent task / gate prompt — the two data-field textareas the chips
 *  appear next to). Falls back to appending when no textarea is focused. */
function insertRef(ref) {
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
function insertSnippet(id) {
  const snip = (state.snippets || []).find((s) => (s.id || s.name) === id);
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
  state.dir = params.get("dir") || "";
  state.name = params.get("name") || "";
  $("wfDirInput").value = state.dir;
  $("wfNameInput").value = state.name;
  if (!state.dir) {
    $("wfValidateStatus").textContent =
      "no dir — open the editor from the dashboard (a dir is required)";
    $("wfValidateStatus").className = "wf-muted err";
    return;
  }
  wireEvents();

  const [agentsRes, templatesRes] = await Promise.all([
    postOp({ op: "workflow.agents", cwd: state.dir }),
    postOp({ op: "workflow.templates" }),
  ]);
  state.agents = agentsRes.ok ? agentsRes.agents || [] : [];
  if (templatesRes.ok) {
    const tpl = templatesRes.templates || {};
    state.snippets = templatesRes.snippets || [];
    const sel = $("wfTemplateSel");
    for (const id of Object.keys(tpl)) {
      const o = document.createElement("option");
      o.value = id;
      o.textContent = id;
      sel.appendChild(o);
    }
  }

  state.loadError = "";
  state.loadErrorBlocking = false;
  if (state.name) {
    const res = await postOp({
      op: "workflow.get",
      cwd: state.dir,
      name: state.name,
    });
    if (!res.ok) {
      state.loadError = res.error || `could not open workflow "${state.name}"`;
      state.loadErrorBlocking = true;
      const el = $("wfValidateStatus");
      el.textContent = state.loadError;
      el.className = "wf-muted err";
    } else if (res.workflow) {
      state.doc = res.workflow;
      state.doc.nodes = state.doc.nodes || {};
      state.doc.edges = state.doc.edges || [];
      state.doc.args = state.doc.args || {};
      state.scope = res.scope || "project";
      updateScopeNote();
    } else {
      state.loadError = `workflow "${state.name}" was not found or is malformed`;
      state.loadErrorBlocking = false;
      const el = $("wfValidateStatus");
      el.textContent = state.loadError;
      el.className = "wf-muted err";
    }
  }
  state.history = typeof WfHistory === "function" ? new WfHistory() : null;
  if (state.history) state.history.reset(state.doc);
  updateHistoryButtons();
  state.loaded = true;
  renderGraph();
  renderInspector();
  if (state.loadError) updateRunButton();
  else void doValidate(true);
}

boot();

// Test hooks (same pattern as app.js: the harness evals this classic
// script with new Function(src)(), so expose the pure helper on window).
window.__wf = {
  state,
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
  esc,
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
