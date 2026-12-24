"use strict";
/* Workflow editor (docs/workflows.md — plan step 8).
 *
 * CSP-compliant classic script (external file, no inline handlers).
 * The graph is a columnar auto-arrangement: longest-path-depth columns,
 * topological row order (the pure layoutGraph below — exposed on window
 * for the test harness, same pattern as app.js's computeTailSet/sig).
 * Nodes are absolutely-positioned HTML divs inside flex columns; wires
 * are an SVG overlay drawn from node bounding boxes after each render
 * (and on window resize). All document changes go through the shared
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

function postOp(op) {
  // No credential header: an authed browser rides the HttpOnly session
  // cookie the server sets on /api/ops (see www/app.js auth notes); fetch
  // attaches it automatically on same-origin requests. A 401 (expired /
  // rotated / absent session) simply surfaces as an error here — the
  // dashboard page owns the password prompt, this editor does not.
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
    if (!res.ok && !body.ok) body.error = body.error || `HTTP ${res.status}`;
    return body;
  });
}

// ── state ─────────────────────────────────────────────────────────────────
const state = {
  dir: "", // storage cwd (from ?dir=; allowlist-verified by the server)
  name: "", // workflow name (editable in the bar)
  scope: "", // "" | "project" | "global" — where the loaded doc came from
  doc: { nodes: {}, edges: [], args: {} },
  agents: [], // workflow.agents catalog (subagent inspector select)
  snippets: [], // workflow.templates → code-snippet palette
  selectedNode: null, // node id
  selectedEdge: null, // index into doc.edges
  wiringFrom: null, // click-to-wire: source node id (next node click = target)
  validateTimer: null,
  validateSeq: 0,
  history: null, // WfHistory snapshot stack (undo/redo)
  loaded: false,
};

function currentDoc() {
  const d = state.doc || {};
  return {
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
  const nodes = (doc && doc.nodes) || {};
  const edges = (doc && Array.isArray(doc.edges) ? doc.edges : []) || [];
  const ids = Object.keys(nodes);
  const known = new Set(ids);
  const preds = new Map(ids.map((i) => [i, []]));
  const succs = new Map(ids.map((i) => [i, []]));
  for (const e of edges) {
    if (e && known.has(e.from) && known.has(e.to)) {
      preds.get(e.to).push(e.from);
      succs.get(e.from).push(e.to);
    }
  }
  const depth = new Map();
  const remaining = new Map(ids.map((i) => [i, preds.get(i).length]));
  const queue = ids.filter((i) => remaining.get(i) === 0);
  for (const i of queue) depth.set(i, 0);
  const topo = [];
  const q = [...queue];
  while (q.length) {
    const n = q.shift();
    topo.push(n);
    for (const m of succs.get(n)) {
      remaining.set(m, remaining.get(m) - 1);
      const d = Math.max(depth.get(m) ?? 0, (depth.get(n) ?? 0) + 1);
      depth.set(m, d);
      if (remaining.get(m) === 0) q.push(m);
    }
  }
  const maxDepth = Math.max(0, ...[...depth.values()].map((d) => d + 1)) - 1;
  const strandedDepth = maxDepth + 1; // cycle members: one final column
  const byDepth = new Map();
  for (const id of ids) {
    const d = depth.has(id) ? depth.get(id) : strandedDepth;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(id);
  }
  const topoPos = new Map(topo.map((id, i) => [id, i]));
  const pos = (id) =>
    topoPos.has(id) ? topoPos.get(id) : Number.MAX_SAFE_INTEGER;
  const columns = [...byDepth.keys()]
    .sort((a, b) => a - b)
    .map((d) => {
      const arr = byDepth.get(d);
      arr.sort((a, b) => pos(a) - pos(b) || a.localeCompare(b));
      return { depth: d, nodes: arr };
    });
  return columns;
}
window.layoutGraph = layoutGraph;

// ── rendering ─────────────────────────────────────────────────────────────
function renderGraph() {
  const cols = $("wfNodeColumns");
  const layout = layoutGraph(state.doc);
  let html = "";
  for (const col of layout) {
    html += '<div class="wf-col">';
    for (const id of col.nodes) {
      const def = state.doc.nodes[id] || {};
      const sel = state.selectedNode === id ? " selected" : "";
      const wm = state.wiringFrom === id ? " wire-mode" : "";
      html += `<div class="wf-node${sel}${wm}" data-node="${esc(id)}">
        <div class="wf-node-id">${esc(id)}</div>
        <div class="wf-node-type">${esc(def.type || "?")}</div>
      </div>`;
    }
    html += "</div>";
  }
  if (!layout.length) {
    html =
      '<div class="wf-muted">no nodes yet — add one in the inspector →</div>';
  }
  cols.innerHTML = html;
  drawWires();
}

function cssEscape(s) {
  // node ids are [A-Za-z0-9._-] (validator charset) — safe in attribute
  // selectors without CSS.escape; this is the belt-and-suspenders half.
  return String(s).replace(/["\\]/g, "\\$&");
}

function drawWires() {
  const svg = $("wfWires");
  const container = $("wfNodeColumns");
  if (!svg || !container) return;
  // Origin = the SVG's own box (the overlay is a sibling of the columns
  // container, and wfGraphArea's padding offsets them relative to each
  // other — relative-to-svg keeps the two in register).
  const sr = svg.getBoundingClientRect();
  svg.setAttribute("width", Math.max(0, sr.width));
  svg.setAttribute("height", Math.max(0, sr.height));
  const paths = (state.doc.edges || [])
    .map((e, i) => {
      const a = container.querySelector(
        `.wf-node[data-node="${cssEscape(e.from)}"]`,
      );
      const b = container.querySelector(
        `.wf-node[data-node="${cssEscape(e.to)}"]`,
      );
      if (!a || !b) return "";
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const x1 = ra.right - sr.left;
      const y1 = ra.top + ra.height / 2 - sr.top;
      const x2 = rb.left - sr.left;
      const y2 = rb.top + rb.height / 2 - sr.top;
      const mx = (x1 + x2) / 2;
      const cls = "wf-wire" + (state.selectedEdge === i ? " wire-active" : "");
      const isMap = e.kind === "map";
      const srcDef = (state.doc.nodes || {})[e.from];
      const srcType = srcDef && srcDef.type;
      const isBranch = srcType === "switch" || srcType === "if";
      const rawLabel = typeof e.label === "string" && e.label ? e.label : "";
      // An `if` edge the user has not labelled yet still gets a name — the
      // branch it leads to — so the graph shows both arms immediately.
      const label = rawLabel || (srcType === "if" ? String(e.to || "") : "");
      const labelEl = label
        ? `<text class="wf-wire-label" x="${mx}" y="${(y1 + y2) / 2 - 6}" text-anchor="middle">${esc(label)}</text>`
        : "";
      return (
        `<path class="${cls}${isMap ? " wire-map" : ""}${isBranch ? " wire-branch" : ""}" data-edge="${i}" ` +
        `d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}"/>` +
        labelEl
      );
    })
    .join("");
  svg.innerHTML = paths;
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
        ? '<label>Fan-out limit (optional, ≤ maxFanOut)</label><input type="number" min="1" data-field="limit" value="" placeholder="none" />'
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
  state.doc.nodes[id] = def;
  state.selectedNode = id;
  state.selectedEdge = null;
  afterChange();
}

function deleteNode(id) {
  if (!state.doc.nodes || !state.doc.nodes[id]) return;
  delete state.doc.nodes[id];
  state.doc.edges = (state.doc.edges || []).filter(
    (e) => e.from !== id && e.to !== id,
  );
  if (state.selectedNode === id) state.selectedNode = null;
  if (state.wiringFrom === id) state.wiringFrom = null;
  state.selectedEdge = null;
  afterChange();
}

function renameNode(oldId, newId) {
  if (!state.doc.nodes || !state.doc.nodes[oldId]) return;
  newId = String(newId || "").trim();
  if (!newId || newId === oldId) return;
  if (state.doc.nodes[newId]) {
    flash("node id already exists");
    return;
  }
  const doc = state.doc;
  doc.nodes[newId] = doc.nodes[oldId];
  delete doc.nodes[oldId];
  for (const e of doc.edges || []) {
    if (e.from === oldId) e.from = newId;
    if (e.to === oldId) e.to = newId;
  }
  for (const def of Object.values(doc.nodes)) {
    if (def && typeof def.input === "string" && def.input === oldId)
      def.input = newId;
    // template refs: rewrite {{oldId}} → {{newId}} (word-boundary safe:
    // {{ and }} delimit the ref, so a substring rename can't over-match
    // beyond the braces — a ref named `ab` won't touch `{{abc}}`).
    if (def && typeof def.task === "string")
      def.task = def.task.replaceAll(`{{${oldId}}}`, `{{${newId}}}`);
    if (def && typeof def.prompt === "string")
      def.prompt = def.prompt.replaceAll(`{{${oldId}}}`, `{{${newId}}}`);
  }
  state.selectedNode = newId;
  afterChange();
}

function addEdge(from, to) {
  if (!from || !to || from === to) return;
  const edges = (state.doc.edges = state.doc.edges || []);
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
    edges.some((e) => e.from === from)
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
  const edges = state.doc.edges || [];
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
  if (state.selectedNode && !state.doc.nodes[state.selectedNode]) {
    state.selectedNode = null;
  }
  if (
    state.selectedEdge !== null &&
    state.selectedEdge !== undefined &&
    !state.doc.edges[state.selectedEdge]
  ) {
    state.selectedEdge = null;
  }
  if (state.wiringFrom && !state.doc.nodes[state.wiringFrom]) {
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
function scheduleValidate() {
  clearTimeout(state.validateTimer);
  state.validateTimer = setTimeout(doValidate, 300);
}

async function doValidate(silent) {
  const seq = ++state.validateSeq;
  const res = await postOp({ op: "workflow.validate", doc: currentDoc() });
  if (seq !== state.validateSeq) return; // stale (a newer change superseded)
  const el = $("wfValidateStatus");
  if (res.ok) {
    el.textContent = "valid ✓";
    el.className = "ok";
  } else if (!silent) {
    el.textContent = `invalid: ${res.error || "validation failed"}`;
    el.className = "err";
  }
  return res.ok;
}

// ── save / load ───────────────────────────────────────────────────────────
async function saveWorkflowDoc() {
  const ok = await doValidate(true);
  const el = $("wfValidateStatus");
  if (!ok) {
    el.textContent = "cannot save — invalid workflow (see status)";
    el.className = "err";
    return;
  }
  const res = await postOp({
    op: "workflow.save",
    cwd: state.dir,
    name: state.name,
    doc: currentDoc(),
  });
  if (res.ok) {
    el.textContent = `saved → ${res.path || "project scope"}`;
    el.className = "ok";
    state.scope = "project";
    updateScopeNote();
  } else {
    el.textContent = `save failed: ${res.error || "unknown error"}`;
    el.className = "err";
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
  state.selectedNode = null;
  state.selectedEdge = null;
  state.wiringFrom = null;
  resetHistory();
  afterChange();
}

function updateScopeNote() {
  const el = $("wfScopeNote");
  el.textContent =
    state.scope === "global"
      ? "(loaded from global — Save creates a project override)"
      : state.scope
        ? `(scope: ${state.scope})`
        : "";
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

  const nameInput = $("wfNameInput");
  nameInput.addEventListener("input", () => {
    state.name = nameInput.value.trim();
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
    const nodeEl = e.target.closest(".wf-node[data-node]");
    if (nodeEl) {
      const id = nodeEl.dataset.node;
      if (state.wiringFrom && state.wiringFrom !== id) {
        const src = state.wiringFrom;
        state.wiringFrom = null;
        addEdge(src, id);
        return;
      }
      state.selectedNode = id;
      state.selectedEdge = null;
      afterChange();
      return;
    }
    const wireEl = e.target.closest("path[data-edge]");
    if (wireEl) {
      state.selectedEdge = Number(wireEl.dataset.edge);
      state.selectedNode = null;
      afterChange();
      return;
    }
    // Click on empty graph area: clear selection.
    if (!e.target.closest(".wf-node")) {
      state.selectedNode = null;
      state.selectedEdge = null;
      state.wiringFrom = null;
      afterChange();
    }
  });

  // Inspector (delegated — it re-renders on every change).
  const insp = $("wfInspector");
  insp.addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset.field !== undefined) onFieldInput(t);
    if (t.dataset.casekey !== undefined || t.dataset.caseval !== undefined)
      onCaseInput(t);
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
    if (t.dataset.caseop !== undefined && t.tagName === "SELECT")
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
      afterChange();
    } else if (act === "wiring") {
      state.wiringFrom = null;
      afterChange();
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
        afterChange();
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

  if (state.name) {
    const res = await postOp({
      op: "workflow.get",
      cwd: state.dir,
      name: state.name,
    });
    if (res.ok && res.workflow) {
      state.doc = res.workflow;
      state.doc.nodes = state.doc.nodes || {};
      state.doc.edges = state.doc.edges || [];
      state.doc.args = state.doc.args || {};
      state.scope = res.scope === "global" ? "global" : "project";
      updateScopeNote();
    }
  }
  state.history = typeof WfHistory === "function" ? new WfHistory() : null;
  if (state.history) state.history.reset(state.doc);
  updateHistoryButtons();
  state.loaded = true;
  renderGraph();
  renderInspector();
  void doValidate(true);
}

boot();

// Test hooks (same pattern as app.js: the harness evals this classic
// script with new Function(src)(), so expose the pure helper on window).
window.__wf = {
  state,
  layoutGraph,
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
