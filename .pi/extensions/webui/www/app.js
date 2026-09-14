// little-coder fleet dashboard (P3: fleet + owner in-browser controls +
// web-UI children with full drive + attached-TUI send/tail + slash palette).
//
// SSE gives free auto-reconnect on owner failover; on (re)connect we
// re-POST `tail` for the open fleet member (a failed-over server starts with
// an empty tail set) and re-poll the open web-UI child's entries. entry.id
// de-dupe keeps both idempotent.
//
// Panes:
//   • fleet member (owner)  → in-browser model/thinking/tools/compact/stop
//                             controls + live tail + slash palette.
//   • fleet member (TUI)    → live tail + send composer (slash-refused).
//   • web-UI child          → full control (prompt/steer/follow-up, stop,
//                             compact, model/thinking, session ops) + slash
//                             palette + extension-request prompts.
const fleetBody = document.querySelector("#fleet tbody");
const childrenBody = document.querySelector("#children tbody");
const connBadge = document.getElementById("conn");
const layout = document.getElementById("layout");
const detailPane = document.getElementById("detailPane");
const detailTitle = document.getElementById("detailTitle");
const detailBadges = document.getElementById("detailBadges");
const memberNotice = document.getElementById("memberNotice");
const controlsEl = document.getElementById("controls");
const slashEl = document.getElementById("slashPalette");
const waitingNote = document.getElementById("waitingNote");
const historyNote = document.getElementById("historyNote");
const entriesEl = document.getElementById("entries");
const composer = document.getElementById("composer");
const composerMode = document.getElementById("composerMode");
const composerModeSelect = document.getElementById("composerModeSelect");
const composerInput = document.getElementById("composerInput");
const composerError = document.getElementById("composerError");
const sendBtn = document.getElementById("sendBtn");

document.getElementById("closeDetail").addEventListener("click", (e) => {
  e.preventDefault();
  closeDetail();
});

const ATTACHED_NOTICE =
  "Attached terminal (TUI) — slash commands (/…) can't be sent from the web UI. Run them in that terminal.";
const OWNER_NOTE =
  "This terminal owns the web UI. In-browser controls act on its session; prompt it in its terminal (or spawn a child below).";

// ── state ──────────────────────────────────────────────────────────────────
let lastSnapshot = null;
let lastOwnerPid = null;
let lastChildren = [];
let allowedDirs = [];
// openPane: null | {kind:"member", pid, member} | {kind:"child", id, child}
let openPane = null;
let seenIds = new Set();
let childSince = null;
let childIdlePolls = 0;
let childSinceGuard = false;
// Render key of the last built #extPrompt (see pollChildExt): the DOM is
// rebuilt only when the rendered request actually changed, so a typed
// free-text answer survives the 2.5 s poll. Reset whenever the pane is
// torn down / re-opened (openPaneBase clears entriesEl).
let extRenderedKey = "";
let childPollMs = 2000;
let childEntriesTimer = null;
let childExtTimer = null;
// Hard cap on transcript <div class="entry"> nodes kept in the DOM (see
// appendEntry trimming). Full history stays in the session file.
const MAX_DOM_ENTRIES = 300;

// esc() comes from esc.js (loaded as a module script before this file —
// see index.html): attribute-safe HTML escaping, unit-tested in esc.test.ts.
function shortCwd(p) {
  if (!p) return "";
  return p.length > 48 ? "…" + p.slice(-47) : p;
}

// ── auth (shared-machine password, /web-ui-password) ────────────────────────
// Server-side salted PBKDF2 verification: the browser stores the typed RAW
// password and sends it over the loopback connection in the
// `X-Web-UI-Password` header (it is no longer a client-computed digest). The
// server re-derives the KDF and compares in constant time; only the salted
// KDF record is ever stored (server-side, in settings). sessionStorage keeps
// the raw password for the tab's lifetime and survives the post-submit
// location.reload(); closing the tab ends the auth session.
const AUTH_PASSWORD_KEY = "webuiAuthPassword";
function getAuthPassword() {
  try {
    return sessionStorage.getItem(AUTH_PASSWORD_KEY) || "";
  } catch {
    return "";
  }
}

async function postOp(body) {
  const headers = { "Content-Type": "application/json" };
  const pw = getAuthPassword();
  if (pw) headers["X-Web-UI-Password"] = pw;
  const res = await fetch("/api/ops", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  let out;
  try {
    out = await res.json();
  } catch {
    out = { ok: false, error: `HTTP ${res.status}` };
  }
  if (res.status === 401) {
    // Bad/absent password: drop the stale one and surface the password
    // prompt (re-entrant 401s are guarded inside showAuthPrompt).
    try {
      sessionStorage.removeItem(AUTH_PASSWORD_KEY);
    } catch {
      /* storage unavailable — the prompt still shows */
    }
    showAuthPrompt(out.error || "password required");
  }
  if (!res.ok && !out.ok) out.error = out.error || `HTTP ${res.status}`;
  return out;
}

// ── fleet list ─────────────────────────────────────────────────────────────
function renderFleet(snap) {
  lastOwnerPid = snap.owner ? snap.owner.pid : null;
  const rows = (snap.members || []).map((m) => {
    const isOwner =
      lastOwnerPid !== null && snap.owner && snap.owner.pid === m.pid;
    const cls =
      (isOwner ? "owner " : "") + (isMemberOpen(m.pid) ? "selected" : "");
    // Both flags at once (a degraded run WHILE the parent holds a slot —
    // the common subagent-degrade case): show running PLUS the uncounted
    // secondary marker, never just one of the two.
    const state = m.slotHeld
      ? '<span class="state-running">running</span>' +
        (m.slotDegraded
          ? ' <span class="state-degraded" title="concurrency degraded — a run started without a slot (uncounted against the cap)">⚠</span>'
          : "")
      : m.slotDegraded
        ? '<span class="state-degraded" title="concurrency degraded — a run started without a slot (uncounted against the cap)">uncounted</span>'
        : '<span class="state-idle">idle</span>';
    const session = m.sessionName
      ? esc(m.sessionName)
      : m.sessionFile
        ? esc(shortCwd(m.sessionFile))
        : '<span class="muted">—</span>';
    return `<tr class="${cls}" data-pid="${m.pid}">
      <td>${esc(String(m.pid))}${isOwner ? ' <span class="badge owner">owner</span>' : ""}</td>
      <td>${esc(shortCwd(m.cwd))}</td>
      <td>${state}</td>
      <td>${esc(m.mode || "")}</td>
      <td>${session}</td>
    </tr>`;
  });
  fleetBody.innerHTML = rows.length
    ? rows.join("")
    : '<tr class="muted"><td colspan="5">no members yet</td></tr>';
  if (
    isMemberOpen() &&
    !(snap.members || []).some((m) => m.pid === openPane.pid)
  ) {
    closeDetail();
    return;
  }
}

function isMemberOpen(pid) {
  return (
    openPane &&
    openPane.kind === "member" &&
    (pid === undefined || openPane.pid === pid)
  );
}
function isChildOpen(id) {
  return (
    openPane &&
    openPane.kind === "child" &&
    (id === undefined || openPane.id === id)
  );
}

function renderChildren(children) {
  lastChildren = children || [];
  const rows = lastChildren.map((c) => {
    const cls = isChildOpen(c.id) ? "selected" : "";
    const state =
      c.status === "ready"
        ? '<span class="state-running">ready</span>'
        : c.status === "dead"
          ? '<span class="state-idle">dead</span>'
          : `<span class="muted">${esc(c.status)}</span>`;
    const pendingExt =
      c.pendingExt > 0
        ? ` <span class="badge">⏸ ${c.pendingExt} UI pending</span>`
        : "";
    const session = c.sessionFile
      ? esc(shortCwd(c.sessionFile))
      : '<span class="muted">—</span>';
    return `<tr class="${cls}" data-child="${c.id}">
      <td>${esc(String(c.id))} <span class="muted">pid ${esc(String(c.pid))}</span></td>
      <td>${esc(shortCwd(c.cwd))}</td>
      <td>${state}${pendingExt}</td>
      <td>${session}</td>
    </tr>`;
  });
  childrenBody.innerHTML = rows.length
    ? rows.join("")
    : '<tr class="muted"><td colspan="4">no web-UI children yet</td></tr>';
  if (isChildOpen() && !lastChildren.some((c) => c.id === openPane.id)) {
    closeDetail();
  }
}

fleetBody.addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-pid]");
  if (!tr) return;
  const m = (lastSnapshot?.members || []).find(
    (x) => x.pid === Number(tr.dataset.pid),
  );
  if (m) openMember(m);
});
childrenBody.addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-child]");
  if (!tr) return;
  const c = lastChildren.find((x) => x.id === Number(tr.dataset.child));
  if (c) openChild(c);
});

// ── detail pane: header ────────────────────────────────────────────────────
function renderDetailHeader(titleText, badgesHtml, notice, noticeClass) {
  detailTitle.textContent = titleText;
  detailBadges.innerHTML = badgesHtml;
  if (notice) {
    memberNotice.textContent = notice;
    memberNotice.className = "notice " + (noticeClass || "");
  } else {
    memberNotice.className = "notice hidden";
  }
}

function openPaneBase() {
  seenIds = new Set();
  childSince = null;
  childIdlePolls = 0;
  childSinceGuard = false;
  childPollMs = 2000;
  extRenderedKey = "";
  detailPane.classList.remove("hidden");
  layout.classList.add("split");
  entriesEl.innerHTML = "";
  historyNote.classList.add("hidden");
  waitingNote.classList.add("hidden");
  composerError.textContent = "";
  composerInput.value = "";
}
function resetPaneSurfaces() {
  controlsEl.innerHTML = "";
  controlsEl.classList.add("hidden");
  slashEl.innerHTML = "";
  slashEl.classList.add("hidden");
  composer.classList.add("hidden");
  composerMode.classList.add("hidden");
  stopChildTimers();
}

function closeDetail() {
  stopChildTimers();
  if (isMemberOpen())
    postOp({ op: "untail", pid: openPane.pid }).catch(() => {});
  openPane = null;
  resetPaneSurfaces();
  detailPane.classList.add("hidden");
  layout.classList.remove("split");
  document
    .querySelectorAll("tr.selected")
    .forEach((t) => t.classList.remove("selected"));
}

// ── member pane (owner / tui) ──────────────────────────────────────────────
function openMember(m) {
  stopChildTimers();
  openPane = { kind: "member", pid: m.pid, member: m };
  openPaneBase();
  resetPaneSurfaces();
  const isOwner = lastOwnerPid !== null && m.pid === lastOwnerPid;
  const parts = [];
  if (isOwner) parts.push('<span class="badge owner">owner</span>');
  if (m.slotHeld) parts.push('<span class="badge running">running</span>');
  if (m.slotDegraded)
    parts.push(
      '<span class="badge degraded" title="concurrency degraded — a run started without a slot (uncounted against the cap)">uncounted</span>',
    );
  if (!m.slotHeld && !m.slotDegraded)
    parts.push('<span class="badge idle">idle</span>');
  if (m.sessionName)
    parts.push(`<span class="badge">${esc(m.sessionName)}</span>`);
  renderDetailHeader(
    `${m.pid} · ${shortCwd(m.cwd)}`,
    parts.join(" "),
    isOwner ? OWNER_NOTE : ATTACHED_NOTICE,
    isOwner ? "owner" : "",
  );
  void postTail(m.pid);
  if (isOwner) {
    renderOwnerControls();
    void loadOwnerSlash();
  } else {
    renderTuiControls(m.pid);
    composer.classList.remove("hidden");
    composerMode.classList.add("hidden");
  }
}

// Minimal controls for an attached TUI member: stop the current turn + compact
// (routed to that member's ops queue; index.ts applies them on its own ctx).
// Slash commands stay terminal-only for attached TUs (rule 6).
function renderTuiControls(pid) {
  controlsEl.innerHTML =
    '<div class="ctl-group">' +
    '<div class="ctl-title">Attached terminal</div>' +
    '<div class="ctl-actions">' +
    '<button data-tctl="abort">Stop</button>' +
    '<button data-tctl="compact">Compact</button>' +
    "</div></div>";
  controlsEl.classList.remove("hidden");
  controlsEl.querySelectorAll("button[data-tctl]").forEach((b) =>
    b.addEventListener("click", () => {
      const op = b.dataset.tctl === "abort" ? "abort" : "compact";
      postOp({ op, pid }).then((r) =>
        r.ok ? toast(op + " sent") : toast(r.error),
      );
    }),
  );
}

function postTail(pid) {
  return postOp({ op: "tail", pid })
    .then((res) => {
      if (!isMemberOpen(pid)) return;
      if (!res.ok) {
        waitingNote.textContent = res.error || "could not tail this member";
        waitingNote.classList.remove("hidden");
        return;
      }
      waitingNote.classList.add("hidden");
      if (Array.isArray(res.history) && res.history.length) {
        for (const entry of res.history)
          appendEntry(entry, { fromHistory: true });
        if (res.history.length >= (res.historyLimit || 200)) {
          historyNote.textContent = `showing last ${res.historyLimit || 200} entries — full history in the terminal`;
          historyNote.classList.remove("hidden");
        }
      }
      scrollIfNearBottom(true);
    })
    .catch(() => {});
}

// ── owner controls ─────────────────────────────────────────────────────────
function controlRow(labelHtml, widgetHtml) {
  return `<div class="ctl-row">${labelHtml}${widgetHtml}</div>`;
}

function renderOwnerControls() {
  controlsEl.innerHTML =
    '<div class="ctl-group">' +
    '<div class="ctl-title">Owner session</div>' +
    '<div id="oc-model" class="muted small">loading…</div>' +
    '<div id="oc-thinking" class="muted small">…</div>' +
    '<div id="oc-tools" class="muted small">…</div>' +
    '<div id="oc-usage" class="muted small">…</div>' +
    '<div class="ctl-actions">' +
    '<button data-ctl="compact">Compact</button>' +
    '<button data-ctl="stop">Stop</button>' +
    '<button data-ctl="rename">Rename…</button>' +
    '<button data-ctl="quit" class="danger">Quit owner</button>' +
    "</div></div>";
  controlsEl.classList.remove("hidden");
  void loadOwnerModel();
  void loadOwnerThinking();
  void loadOwnerTools();
  void loadOwnerUsage();
  controlsEl
    .querySelectorAll("button[data-ctl]")
    .forEach((b) =>
      b.addEventListener("click", () => ownerAction(b.dataset.ctl)),
    );
}

async function loadOwnerModel() {
  const el = document.getElementById("oc-model");
  if (!el) return;
  const res = await postOp({ op: "owner_models" });
  if (!res.ok) {
    el.textContent = "models unavailable";
    return;
  }
  const opts = (res.models || [])
    .map((m) => {
      const cur =
        res.current &&
        res.current.provider === m.provider &&
        res.current.id === m.id
          ? " selected"
          : "";
      return `<option value="${esc(m.provider)}|${esc(m.id)}"${cur}>${esc(m.provider)} / ${esc(m.id)}</option>`;
    })
    .join("");
  el.innerHTML = controlRow(
    "Model",
    `<select id="oc-modelSel">${opts}</select>`,
  );
  document.getElementById("oc-modelSel").addEventListener("change", (e) => {
    const [provider, id] = e.target.value.split("|");
    postOp({
      op: "owner_control",
      name: "set_model",
      provider,
      modelId: id,
    }).then((r) => {
      if (!r.ok) toast(r.error);
      else void loadOwnerUsage();
    });
  });
}

async function loadOwnerThinking() {
  const el = document.getElementById("oc-thinking");
  if (!el) return;
  const res = await postOp({ op: "owner_thinking" });
  if (!res.ok) {
    el.textContent = "thinking unavailable";
    return;
  }
  const opts = (res.levels || [])
    .map(
      (l) => `<option${l === res.level ? " selected" : ""}>${esc(l)}</option>`,
    )
    .join("");
  el.innerHTML = controlRow(
    "Thinking",
    `<select id="oc-thinkSel">${opts}</select>`,
  );
  document.getElementById("oc-thinkSel").addEventListener("change", (e) => {
    postOp({
      op: "owner_control",
      name: "set_thinking",
      level: e.target.value,
    }).then((r) => {
      if (!r.ok) toast(r.error);
    });
  });
}

async function loadOwnerTools() {
  const el = document.getElementById("oc-tools");
  if (!el) return;
  const res = await postOp({ op: "owner_tools" });
  if (!res.ok) {
    el.textContent = "tools unavailable";
    return;
  }
  const active = new Set(res.active || []);
  const boxes = (res.all || [])
    .filter((t) => t && t.name)
    .map(
      (t) =>
        `<label class="tool-chk"><input type="checkbox" value="${esc(t.name)}"${active.has(t.name) ? " checked" : ""} />${esc(t.name)}</label>`,
    )
    .join("");
  el.innerHTML = controlRow(
    "Tools",
    `<div class="tools-wrap">${boxes}<button id="oc-toolsApply" class="mini">apply</button></div>`,
  );
  document.getElementById("oc-toolsApply").addEventListener("click", () => {
    const tools = Array.from(
      el.querySelectorAll("input[type=checkbox]:checked"),
    ).map((c) => c.value);
    postOp({ op: "owner_control", name: "set_tools", tools }).then((r) => {
      if (!r.ok) toast(r.error);
      else void loadOwnerTools();
    });
  });
}

async function loadOwnerUsage() {
  const el = document.getElementById("oc-usage");
  if (!el) return;
  const res = await postOp({ op: "owner_usage" });
  if (!res.ok) {
    el.textContent = "usage unavailable";
    return;
  }
  const u = res.usage || {};
  const pct = typeof u.percent === "number" ? `${u.percent}%` : "—";
  const hasTokens = u.tokens !== null && u.tokens !== undefined;
  const hasWindow = u.contextWindow !== null && u.contextWindow !== undefined;
  const tokens =
    hasTokens && hasWindow
      ? ` · ${esc(String(u.tokens))}/${esc(String(u.contextWindow))}`
      : "";
  el.innerHTML = `<span class="muted small">context ${esc(pct)}${tokens} · ${res.isIdle ? "idle" : "busy"}</span>`;
}

function ownerAction(name) {
  if (name === "rename") {
    const cur =
      openPane && openPane.member && openPane.member.sessionName
        ? openPane.member.sessionName
        : "";
    const v = prompt("Rename session:", cur);
    if (v === null) return;
    postOp({ op: "owner_control", name: "rename", name: v.trim() }).then((r) =>
      r.ok ? toast("renamed") : toast(r.error),
    );
    return;
  }
  if (name === "quit") {
    if (
      !confirm(
        "Quit the owner process? The web UI will fail over to another member.",
      )
    )
      return;
    postOp({ op: "owner_control", name: "quit" }).then((r) =>
      toast(r.ok ? "owner quitting…" : r.error),
    );
    return;
  }
  postOp({ op: "owner_control", name }).then((r) => {
    if (!r.ok) toast(r.error);
    if (name === "compact" || name === "stop") void loadOwnerUsage();
  });
}

async function loadOwnerSlash() {
  const res = await postOp({ op: "owner_commands" });
  if (!res.ok) return;
  renderSlash(res.commands || [], "owner");
}

// ── child pane ─────────────────────────────────────────────────────────────
// Adaptive poll cadence for child entries: 2000 ms while active, 5000 ms
// after 3 idle polls, 15000 ms after 8 (capped). A poll is idle when it
// appended no new entries. The timer is cleared and re-set when the step
// changes (childEntriesTimer is the shared timer var; childExtTimer — the
// extension-request poll — is untouched).
function childPollStep(idle) {
  if (idle >= 8) return 15000;
  if (idle >= 3) return 5000;
  return 2000;
}
function onChildPollTick(id) {
  void pollChildEntries(id).then((added) => {
    if (!isChildOpen(id)) return;
    childIdlePolls = added > 0 ? 0 : childIdlePolls + 1;
    const step = childPollStep(childIdlePolls);
    if (step === childPollMs) return;
    childPollMs = step;
    clearInterval(childEntriesTimer);
    childEntriesTimer = setInterval(() => {
      if (isChildOpen(id)) onChildPollTick(id);
    }, step);
  });
}

function openChild(c) {
  stopChildTimers();
  openPane = { kind: "child", id: c.id, child: c };
  openPaneBase();
  resetPaneSurfaces();
  renderDetailHeader(
    `child ${c.id} · ${shortCwd(c.cwd)}`,
    `<span class="badge child">web-rpc</span> <span class="badge ${c.status === "ready" ? "running" : "idle"}">${esc(c.status)}</span>`,
    "Web-UI child (RPC) — full control below.",
    "",
  );
  renderChildControls(c);
  composer.classList.remove("hidden");
  composerMode.classList.remove("hidden");
  void loadChildSlash(c.id);
  void pollChildEntries(c.id);
  childEntriesTimer = setInterval(() => {
    if (isChildOpen(c.id)) onChildPollTick(c.id);
  }, childPollMs);
  childExtTimer = setInterval(() => {
    if (isChildOpen(c.id)) void pollChildExt(c.id);
  }, 2500);
}

function stopChildTimers() {
  if (childEntriesTimer) {
    clearInterval(childEntriesTimer);
    childEntriesTimer = null;
  }
  if (childExtTimer) {
    clearInterval(childExtTimer);
    childExtTimer = null;
  }
}

async function pollChildEntries(id) {
  const body = { op: "child_get_entries", id };
  if (childSince !== null) body.since = childSince;
  let res = await postOp(body);
  if (!res.ok && childSince !== null) {
    // `since` id no longer exists — the child session was reset (/new,
    // resume, …). Clear the pane and re-fetch the full transcript once.
    // (The ext prompt host dies with entriesEl — drop the render key too.)
    entriesEl.innerHTML = "";
    seenIds = new Set();
    childSince = null;
    extRenderedKey = "";
    if (!isChildOpen(id)) return 0;
    res = await postOp({ op: "child_get_entries", id });
  }
  if (!isChildOpen(id) || !res.ok) return 0;
  const data = res.data || {};
  const entries = Array.isArray(data)
    ? data
    : data.entries || data.messages || [];
  let added = 0;
  if (Array.isArray(entries) && entries.length) {
    if (childSinceGuard && entries.every((e) => typeof e.id !== "string")) {
      // The FIRST id-less poll already appended this transcript and
      // latched childSinceGuard; the cursor can never advance, so every
      // later poll would just re-fetch the same window and duplicate each
      // node (id-only dedupe can't catch id-less entries). Append nothing
      // and report an honest 0 so the adaptive cadence can slow down.
      return 0;
    }
    for (const entry of entries)
      if (appendEntry(entry, { fromHistory: false })) added++;
    const last = entries[entries.length - 1];
    if (typeof last.id === "string") {
      childSince = last.id;
      childSinceGuard = false;
    } else if (
      !childSinceGuard &&
      entries.every((e) => typeof e.id !== "string")
    ) {
      // No ids at all: the cursor can't advance, so a full fetch once
      // (childSince = null) beats re-polling the same window forever.
      // The guard stops the follow-up id-less polls from re-appending
      // (early return above); it clears on a cursor advance.
      childSince = null;
      childSinceGuard = true;
    }
  }
  scrollIfNearBottom(false);
  return added;
}

function renderChildControls(c) {
  controlsEl.innerHTML =
    '<div class="ctl-group">' +
    '<div class="ctl-title">Child ' +
    esc(String(c.id)) +
    "</div>" +
    '<div id="cc-model" class="muted small">…</div>' +
    '<div id="cc-thinking" class="muted small">…</div>' +
    '<div class="ctl-actions">' +
    '<button data-cctl="stop">Stop</button>' +
    '<button data-cctl="stopbash">Stop bash</button>' +
    '<button data-cctl="compact">Compact</button>' +
    '<button data-cctl="new">New session</button>' +
    '<button data-cctl="clone">Clone</button>' +
    '<button data-cctl="export">Export HTML…</button>' +
    '<button data-cctl="name">Rename…</button>' +
    "</div></div>";
  controlsEl.classList.remove("hidden");
  void loadChildModel(c.id);
  void loadChildThinking(c.id);
  controlsEl
    .querySelectorAll("button[data-cctl]")
    .forEach((b) =>
      b.addEventListener("click", () => childAction(c.id, b.dataset.cctl)),
    );
}

async function loadChildModel(id) {
  const el = document.getElementById("cc-model");
  if (!el) return;
  const res = await postOp({ op: "owner_models" });
  if (!res.ok) {
    el.textContent = "models unavailable";
    return;
  }
  const opts = (res.models || [])
    .map(
      (m) =>
        `<option value="${esc(m.provider)}|${esc(m.id)}">${esc(m.provider)} / ${esc(m.id)}</option>`,
    )
    .join("");
  el.innerHTML = controlRow(
    "Set model",
    `<select id="cc-modelSel">${opts}</select>`,
  );
  document.getElementById("cc-modelSel").addEventListener("change", (e) => {
    const [provider, modelId] = e.target.value.split("|");
    postOp({ op: "child_set_model", id, provider, modelId }).then((r) => {
      if (!r.ok) toast(r.error);
      else {
        appendEntry({ type: "model_change", modelId });
        toast("model set");
      }
    });
  });
}

async function loadChildThinking(id) {
  const el = document.getElementById("cc-thinking");
  if (!el) return;
  const levels = ["off", "minimal", "low", "medium", "high"];
  el.innerHTML = controlRow(
    "Set thinking",
    `<select id="cc-thinkSel">${levels.map((l) => `<option>${esc(l)}</option>`).join("")}</select>`,
  );
  document.getElementById("cc-thinkSel").addEventListener("change", (e) => {
    postOp({ op: "child_set_thinking", id, level: e.target.value }).then(
      (r) => {
        if (!r.ok) toast(r.error);
        else
          appendEntry({
            type: "thinking_level_change",
            thinkingLevel: e.target.value,
          });
      },
    );
  });
}

function childAction(id, name) {
  if (name === "stop")
    return postOp({ op: "child_abort", id }).then(
      (r) => r.ok || toast(r.error),
    );
  if (name === "stopbash")
    return postOp({ op: "child_abort_bash", id }).then(
      (r) => r.ok || toast(r.error),
    );
  if (name === "compact") {
    const ci = prompt("Compact with custom instructions? (optional)", "");
    postOp({
      op: "child_compact",
      id,
      customInstructions: ci || undefined,
    }).then((r) =>
      r.ok ? appendEntry({ type: "compaction" }) : toast(r.error),
    );
    return;
  }
  if (name === "new") {
    if (
      !confirm(
        "Start a new session in this child? Current history is kept on disk.",
      )
    )
      return;
    postOp({ op: "child_new_session", id }).then((r) => {
      if (!r.ok) toast(r.error);
      else {
        entriesEl.innerHTML = "";
        seenIds = new Set();
        childSince = null;
        childIdlePolls = 0;
        childSinceGuard = false;
        toast("new session");
      }
    });
    return;
  }
  if (name === "clone")
    return postOp({ op: "child_clone", id }).then(
      (r) => r.ok || toast(r.error),
    );
  if (name === "export") {
    const out = prompt("Export to HTML at path (optional):", "");
    postOp({ op: "child_export_html", id, outputPath: out || undefined }).then(
      (r) => toast(r.ok ? "exported" : r.error),
    );
    return;
  }
  if (name === "name") {
    const v = prompt("Set session name:", "");
    if (v === null) return;
    postOp({ op: "child_set_session_name", id, name: v.trim() }).then(
      (r) => r.ok || toast(r.error),
    );
    return;
  }
}

async function loadChildSlash(id) {
  const res = await postOp({ op: "child_get_commands", id });
  if (!res.ok || !isChildOpen(id)) return;
  renderSlash(res.commands || [], "child", id);
}

// ── extension-request prompt (web-UI child) ────────────────────────────────
async function pollChildExt(id) {
  const res = await postOp({ op: "child_ext_pending", id });
  if (!isChildOpen(id) || !res.ok) return;
  const reqs = res.requests || [];
  const host = document.getElementById("extPrompt");
  if (!reqs.length) {
    if (host) host.remove();
    return;
  }
  const r = reqs[0];
  // Render key: rebuild the host ONLY when the request actually changed
  // (new request id, title, or options). Same request re-polled → identical
  // key → the DOM (typed #extFree value + focus) is left untouched.
  const key =
    r.id +
    "|" +
    (r.title || "") +
    "|" +
    (Array.isArray(r.options) ? r.options.join("\u0000") : "");
  if (host && key === extRenderedKey) return;
  if (!host) {
    const d = document.createElement("div");
    d.id = "extPrompt";
    d.className = "ext-prompt";
    // Spared from the 300-entry trim (same marker as the trim note).
    d.setAttribute("data-trim-note", "1");
    entriesEl.appendChild(d);
  }
  const h = document.getElementById("extPrompt");
  const options = Array.isArray(r.options) ? r.options : [];
  h.innerHTML =
    `<div class="ext-title">${esc(r.title || r.method || "extension request")}</div>` +
    `<div class="ext-options">` +
    options
      .map(
        (o) =>
          `<button data-extopt="${esc(String(o))}">${esc(String(o))}</button>`,
      )
      .join("") +
    `<input id="extFree" placeholder="or type a value…" />` +
    `<button id="extOk">respond</button><button id="extCancel" class="muted">dismiss</button></div>`;
  const respond = (value) =>
    postOp({ op: "child_ext_response", id, reqId: r.id, response: { value } });
  h.querySelectorAll("[data-extopt]").forEach((b) =>
    b.addEventListener("click", () =>
      respond(b.dataset.extopt).then((x) =>
        x.ok ? h.remove() : toast(x.error),
      ),
    ),
  );
  const okBtn = document.getElementById("extOk");
  if (okBtn)
    okBtn.addEventListener("click", () => {
      const free = document.getElementById("extFree");
      respond(free ? free.value : undefined).then((x) =>
        x.ok ? h.remove() : toast(x.error),
      );
    });
  const cancel = document.getElementById("extCancel");
  if (cancel) cancel.addEventListener("click", () => h.remove());
  extRenderedKey = key;
  scrollIfNearBottom(true);
}

// ── slash palette ──────────────────────────────────────────────────────────
function renderSlash(commands, target, childId) {
  if (!commands.length) {
    slashEl.classList.add("hidden");
    return;
  }
  slashEl.innerHTML =
    '<div class="slash-title">slash</div>' +
    commands
      .map(
        (c) =>
          `<button class="slash-btn${c.drivable === "terminal" ? " terminal" : ""}" data-cmd="${esc(c.name)}" title="${esc(c.description || "")}">/${esc(c.name)}</button>`,
      )
      .join("");
  slashEl.classList.remove("hidden");
  slashEl
    .querySelectorAll("button[data-cmd]")
    .forEach((b) =>
      b.addEventListener("click", () =>
        handleSlash(b.dataset.cmd, target, childId),
      ),
    );
}

function handleSlash(name, target, childId) {
  if (target === "owner") {
    switch (name) {
      case "compact":
        ownerAction("compact");
        return;
      case "stop":
        ownerAction("stop");
        return;
      case "rename":
        ownerAction("rename");
        return;
      case "new":
        return toast("run /new in the owner terminal (or spawn a child)");
      case "resume":
        return toast("use + New session → resume");
      default:
        return toast(`/${name} runs in the owner terminal`);
    }
  }
  if (target === "child") {
    switch (name) {
      case "compact":
        childAction(childId, "compact");
        return;
      case "new":
        childAction(childId, "new");
        return;
      case "clone":
        childAction(childId, "clone");
        return;
      case "export":
        childAction(childId, "export");
        return;
      case "name":
        childAction(childId, "name");
        return;
      case "stop":
        childAction(childId, "stop");
        return;
      default:
        return toast(
          `/${name} — run in the child terminal (RPC) or type it as text`,
        );
    }
  }
}

// ── composer (tui member send / child prompt-steer-followup) ───────────────
function submitComposer() {
  if (!openPane) return;
  const text = composerInput.value;
  if (!text.trim()) return;
  composerError.textContent = "";
  sendBtn.disabled = true;
  let p;
  if (openPane.kind === "member") {
    if (text.trimStart().startsWith("/")) {
      composerError.textContent = ATTACHED_NOTICE;
      sendBtn.disabled = false;
      return;
    }
    p = postOp({ op: "send", pid: openPane.pid, text });
  } else {
    const mode = composerModeSelect.value;
    const op =
      mode === "steer"
        ? "child_steer"
        : mode === "followUp"
          ? "child_follow_up"
          : "child_prompt";
    p = postOp({ op, id: openPane.id, message: text });
  }
  p.then((res) => {
    if (res.ok) composerInput.value = "";
    else composerError.textContent = res.error || "send failed";
  })
    .catch((err) => {
      composerError.textContent = String(err);
    })
    .finally(() => {
      sendBtn.disabled = false;
    });
}
sendBtn.addEventListener("click", submitComposer);
composerInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    submitComposer();
  }
});

// ── spawn / resume dialog ──────────────────────────────────────────────────
const spawnDialog = document.getElementById("spawnDialog");
const spawnDir = document.getElementById("spawnDir");
const spawnModel = document.getElementById("spawnModel");
const spawnThinking = document.getElementById("spawnThinking");
const spawnPrompt = document.getElementById("spawnPrompt");
const spawnResume = document.getElementById("spawnResume");
const resumeSession = document.getElementById("resumeSession");
const spawnError = document.getElementById("spawnError");

document
  .getElementById("newSessionBtn")
  .addEventListener("click", openSpawnDialog);
document
  .getElementById("spawnCancel")
  .addEventListener("click", closeSpawnDialog);
spawnDialog.addEventListener("click", (e) => {
  if (e.target === spawnDialog) closeSpawnDialog();
});
document.getElementById("spawnBtn").addEventListener("click", doSpawn);

async function openSpawnDialog() {
  spawnError.textContent = "";
  spawnPrompt.value = "";
  spawnThinking.value = "";
  const dirs = await postOp({ op: "dirs" });
  allowedDirs = dirs.ok ? dirs.dirs || [] : [];
  spawnDir.innerHTML = allowedDirs.length
    ? `<option value="">—</option>` +
      allowedDirs
        .map((d) => `<option value="${esc(d)}">${esc(d)}</option>`)
        .join("")
    : '<option value="">(none allowed)</option>';
  const models = await postOp({ op: "owner_models" });
  if (models.ok) {
    spawnModel.innerHTML =
      '<option value="">default</option>' +
      (models.models || [])
        .map(
          (m) =>
            `<option value="${esc(m.provider)}|${esc(m.id)}">${esc(m.provider)} / ${esc(m.id)}</option>`,
        )
        .join("");
  } else {
    spawnModel.innerHTML = '<option value="">default</option>';
  }
  spawnResume.classList.add("hidden");
  resumeSession.innerHTML = '<option value="">—</option>';
  spawnDialog.classList.remove("hidden");
  void loadResumeSessions();
}
function closeSpawnDialog() {
  spawnDialog.classList.add("hidden");
}

spawnDir.addEventListener("change", loadResumeSessions);
async function loadResumeSessions() {
  const cwd = spawnDir.value;
  resumeSession.innerHTML = '<option value="">—</option>';
  if (!cwd) {
    spawnResume.classList.add("hidden");
    return;
  }
  const res = await postOp({ op: "sessions", cwd });
  const sessions = res.ok ? res.sessions || [] : [];
  if (!sessions.length) {
    spawnResume.classList.add("hidden");
    return;
  }
  resumeSession.innerHTML =
    '<option value="">—</option>' +
    sessions
      .map(
        (s) =>
          `<option value="${esc(s.path)}">${esc(s.name || s.path)}</option>`,
      )
      .join("");
  spawnResume.classList.remove("hidden");
}

async function doSpawn() {
  const cwd = spawnDir.value;
  if (!cwd) {
    spawnError.textContent = "choose a directory";
    return;
  }
  const resume = resumeSession.value;
  const modelParts = spawnModel.value ? spawnModel.value.split("|") : undefined;
  const thinking = spawnThinking.value || undefined;
  const initialPrompt = spawnPrompt.value.trim() || undefined;
  spawnBtn.disabled = true;
  spawnError.textContent = "";
  let res;
  try {
    res = resume
      ? await postOp({ op: "child_resume", cwd, sessionFile: resume })
      : await postOp({
          op: "child_spawn",
          cwd,
          initialPrompt,
          model: modelParts
            ? { provider: modelParts[0], id: modelParts[1] }
            : undefined,
          thinking,
        });
  } catch (e) {
    spawnError.textContent = String(e);
    spawnBtn.disabled = false;
    return;
  }
  spawnBtn.disabled = false;
  if (!res.ok) {
    spawnError.textContent = res.error || "spawn failed";
    return;
  }
  closeSpawnDialog();
  const id = res.id;
  await refreshChildren();
  const c = lastChildren.find((x) => x.id === id) || {
    id,
    pid: res.pid,
    cwd,
    sessionFile: res.sessionFile,
    status: "starting",
  };
  setTimeout(() => {
    refreshChildren().then(() => {
      const fresh = lastChildren.find((x) => x.id === id);
      if (fresh || c) openChild(fresh || c);
    });
  }, 400);
}

// ── children poll ──────────────────────────────────────────────────────────
function refreshChildren() {
  return postOp({ op: "children" })
    .then((res) => {
      if (res.ok) renderChildren(res.children);
      if (res.ok && Array.isArray(res.allowedDirs))
        allowedDirs = res.allowedDirs;
    })
    .catch(() => {});
}

// P5: adaptive dashboard polling. The children re-fetch is the FALLBACK
// transport: while the SSE stream is connected it already delivers
// fleet/entry changes (and the browser keeps the EventSource live even in a
// background tab, while throttling setInterval hard), so we SKIP the tick
// when the tab is hidden AND the stream is up. When the SSE is down
// (connecting/closed/error — e.g. the owner just failed over and the
// re-open loop in openSse hasn't succeeded yet) we MUST keep polling even
// while hidden, because the poll is the only thing keeping state fresh (and
// re-establishing it) — that is exactly the fallback we must not break.
function sseConnected() {
  return !!sse && sse.readyState === EventSource.OPEN;
}
setInterval(() => {
  if (document.hidden && sseConnected()) return; // SSE delivering — skip
  void refreshChildren();
}, 2500);

// ── entry rendering ────────────────────────────────────────────────────────
function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}
function toolCallLines(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === "toolCall")
    .map((b) => {
      let args = "";
      try {
        args = JSON.stringify(b.arguments ?? {});
        if (args.length > 80) args = args.slice(0, 77) + "…";
      } catch {
        args = "{}";
      }
      return `⚙ ${b.name || "tool"} ${args}`;
    });
}
function thinkingText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "thinking" && typeof b.thinking === "string")
    .map((b) => b.thinking)
    .join("\n");
}

function appendEntry(entry, opts = {}) {
  // Returns true when a new <div> was appended to the transcript (used by
  // the child poll loop to detect idle polls); false on dedupe/no-op.
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.id === "string") {
    if (seenIds.has(entry.id)) return false;
    seenIds.add(entry.id);
  }
  const el = document.createElement("div");
  const before =
    entriesEl.scrollHeight - entriesEl.scrollTop - entriesEl.clientHeight;
  el.className = "entry";
  if (entry.type === "message" && entry.message) {
    renderMessage(el, entry.message);
  } else if (entry.type === "model_change") {
    el.className = "entry system";
    el.textContent = `model: ${entry.model || entry.modelId || "changed"}`;
  } else if (entry.type === "thinking_level_change") {
    el.className = "entry system";
    el.textContent = `thinking: ${entry.thinkingLevel ?? "changed"}`;
  } else if (entry.type === "compaction") {
    el.className = "entry system";
    el.textContent = "— context compacted —";
  } else if (entry.type === "custom_message" && entry.message) {
    renderMessage(el, entry.message);
  }
  let appended = false;
  if (el.hasChildNodes() || el.textContent) {
    appended = true;
    entriesEl.appendChild(el);
    // Trim oldest entries beyond the cap. The trim marker is NEVER removed
    // (once prepended it stays first, so trimming keeps working while the
    // marker is present — we just skip it when picking a victim).
    let removedAny = false;
    while (entriesEl.children.length > MAX_DOM_ENTRIES) {
      const victim = [...entriesEl.children].find(
        (c) => !c.hasAttribute("data-trim-note"),
      );
      if (!victim) break;
      victim.remove();
      removedAny = true;
    }
    if (removedAny && !entriesEl.querySelector("[data-trim-note]")) {
      const marker = document.createElement("div");
      marker.className = "entry system";
      marker.setAttribute("data-trim-note", "1");
      marker.textContent =
        "… older entries trimmed — full history in the session file";
      entriesEl.prepend(marker);
    }
  }
  scrollIfNearBottom(opts.fromHistory, before);
  return appended;
}

function scrollIfNearBottom(force, beforeDelta) {
  const nearBottom =
    beforeDelta === null || beforeDelta === undefined ? true : beforeDelta < 80;
  if (force || nearBottom) entriesEl.scrollTop = entriesEl.scrollHeight;
}

function renderMessage(el, msg) {
  const role = msg && msg.role;
  if (role === "user") {
    el.className = "entry user";
    el.innerHTML = `<div class="who">you</div><div class="text"></div>`;
    el.querySelector(".text").textContent = contentText(msg.content) || "";
  } else if (role === "assistant") {
    el.className = "entry assistant";
    const text = contentText(msg.content);
    const tools = toolCallLines(msg.content);
    const think = thinkingText(msg.content);
    let html = `<div class="who">assistant</div>`;
    if (think)
      html += `<details class="think"><summary>thinking</summary><pre></pre></details>`;
    if (text) html += `<div class="text"></div>`;
    tools.forEach(() => {
      html += `<div class="toolcall"></div>`;
    });
    el.innerHTML = html;
    if (think) el.querySelector(".think pre").textContent = think;
    if (text) el.querySelector(".text").textContent = text;
    tools.forEach((t, i) => {
      el.querySelectorAll(".toolcall")[i].textContent = t;
    });
  } else if (role === "toolResult") {
    el.className = "entry toolresult";
    el.innerHTML = `<div class="who">${esc(msg.name || "tool result")}</div>`;
    const text = contentText(msg.content);
    if (text) {
      const d = document.createElement("details");
      d.className = "result-details";
      d.innerHTML = `<summary>result</summary><pre></pre>`;
      d.querySelector("pre").textContent =
        text.length > 2000 ? text.slice(0, 1997) + "…" : text;
      el.appendChild(d);
    }
  } else {
    el.className = "entry system";
    el.textContent = contentText(msg && msg.content) || role || "";
  }
}

// ── password prompt (page-level, above everything) ─────────────────────────
let authPromptOpen = false;
function showAuthPrompt(message) {
  if (authPromptOpen) return; // one prompt at a time (re-entrant 401s)
  authPromptOpen = true;
  const overlay = document.createElement("div");
  overlay.id = "authOverlay";
  overlay.className = "auth-overlay";
  // Inline styles (style.css is out of scope for this change): page-level
  // modal above everything, using the sheet's own CSS variables.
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
  const fail = (msg) => {
    errEl.textContent = msg;
  };
  const submit = () => {
    const pw = input.value;
    if (!pw) {
      fail("enter a password");
      return;
    }
    btn.disabled = true;
    setTimeout(() => {
      btn.disabled = false;
    }, 1500);
    try {
      // Store the RAW password (not a digest) — the server re-derives the
      // PBKDF2 digest server-side from it over the loopback connection.
      try {
        sessionStorage.setItem(AUTH_PASSWORD_KEY, pw);
      } catch {
        /* sessionStorage unavailable — the 401 loop will re-prompt */
      }
      location.reload(); // clean re-sync: SSE + all state re-fetch w/ password
    } finally {
      btn.disabled = false;
    }
  };
  btn.addEventListener("click", () => submit());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
  card.append(title, text, input, errEl, btn);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  input.focus();
}

// ── toast ──────────────────────────────────────────────────────────────────
let toastTimer = null;
function toast(msg) {
  let t = document.getElementById("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.className = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 3500);
}

// ── SSE ────────────────────────────────────────────────────────────────────
function markConnected() {
  connBadge.textContent = "live";
  connBadge.classList.add("ok");
}

// Client-managed EventSource: the server issues one-shot short-lived tickets
// (a NEW ticket is required for EVERY EventSource connection, including
// reconnects), so EventSource's built-in auto-retry (which would reuse the
// same, already-consumed ticket URL) must NOT be relied upon. openSse()
// mints a fresh ticket via postOp (which already sends the stored
// X-Web-UI-Password header and routes 401 → showAuthPrompt), creates the
// EventSource, and stores it in the module-level `sse`. The generation
// counter (sseGen) ensures a stale EventSource's handlers never act after a
// newer connection supersedes it.
let sse = null;
let sseGen = 0;

function openSse() {
  const gen = ++sseGen;
  postOp({ op: "stream_ticket" })
    .then((res) => {
      if (gen !== sseGen) return; // superseded by a newer openSse call
      const ticket = res && res.ticket;
      if (!res.ok || !ticket) {
        // 401 → postOp already surfaced the auth prompt; don't spin — the
        // password submit does location.reload(), which re-opens the SSE.
        return;
      }
      if (sse && sse.readyState !== EventSource.CLOSED) sse.close();
      const es = new EventSource(
        "/events?ticket=" + encodeURIComponent(ticket),
      );
      sse = es;
      es.addEventListener("open", () => {
        if (gen !== sseGen) return;
        markConnected();
        void refreshChildren();
        if (isMemberOpen()) void postTail(openPane.pid);
      });
      es.addEventListener("fleet.update", (e) => {
        if (gen !== sseGen) return;
        try {
          lastSnapshot = JSON.parse(e.data);
          renderFleet(lastSnapshot);
          if (isMemberOpen()) {
            const m = (lastSnapshot.members || []).find(
              (x) => x.pid === openPane.pid,
            );
            if (m) openPane.member = m;
          }
        } catch {
          /* ignore malformed frames */
        }
        markConnected();
      });
      es.addEventListener("entry", (e) => {
        if (gen !== sseGen) return;
        let data;
        try {
          data = JSON.parse(e.data);
        } catch {
          return;
        }
        if (isMemberOpen(data && data.pid)) {
          waitingNote.classList.add("hidden");
          appendEntry(data.entry, { fromHistory: false });
        }
      });
      es.onerror = (e) => {
        if (gen !== sseGen) return; // superseded — do nothing
        if (e && e.data) {
          // Server-sent error frame (not a disconnect)
          try {
            const d = JSON.parse(e.data);
            if (d && d.message) composerError.textContent = d.message;
          } catch {
            /* malformed server error frame */
          }
          return;
        }
        // Disconnect: stop EventSource's built-in retry (which would reuse
        // the same, already-consumed ticket URL) and re-open with a fresh
        // ticket. Closing first guarantees no second onerror can fire.
        connBadge.textContent = "reconnecting…";
        connBadge.classList.remove("ok");
        es.close();
        void openSse();
      };
    })
    .catch(() => {
      // Server unreachable (fetch rejects on refused sockets — e.g. the
      // owner just died and no successor has bound the port yet). The badge
      // already says "reconnecting…"; retry on the next beat so the stream
      // comes back when the server does (the old built-in auto-retry used
      // to provide this for free).
      if (gen === sseGen) setTimeout(openSse, 2500);
    });
}
void openSse();

// initial children fetch
void refreshChildren();
