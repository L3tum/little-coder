// little-coder fleet dashboard (CCTV wall + focus overlay + owner in-browser
// controls + web-UI children with full drive + attached-TUI send/tail +
// slash drop-down + subagent grouping).
//
// SSE gives free auto-reconnect on owner failover; on (re)connect we
// re-POST `tail` for every member the wall follows (a failed-over server
// starts with an empty tail set) — entry.id de-dupe keeps it idempotent.
//
// Layout:
//   • wall        → one live "screen" card per fleet member (mini transcript
//                   from a per-pid tail buffer, auto-tailed).
//   • topbar      → New session button + compact web-UI children table.
//   • focus overlay→ full transcript + composer + controls for the clicked
//                   member/child (Esc / back → wall).
//   • subagents   → grouped under their parent card (⌁N sub badge); clicking
//                   one opens its transcript nested inside the parent focus.
//
// Panes:
//   • fleet member (owner)  → in-browser model/thinking/tools/compact/stop
//                             controls + live tail + slash drop-down.
//   • fleet member (TUI)    → live tail + send composer (slash-refused).
//   • fleet member (subagent) → transcript only (print mode, no ops poll).
//   • web-UI child          → full control (prompt/steer/follow-up, stop,
//                             compact, model/thinking, session ops) + slash
//                             drop-down + extension-request prompts.

// `esc` is not an import: esc.js is loaded as a module <script> before this
// file and publishes itself as `window.esc` (see esc.js's header), so the bare
// name resolves through the global scope. Declared for the linter's no-undef.
/* global esc */

/**
 * Look up a required element from the static dashboard document.
 * @param {string} id
 * @returns {HTMLElement}
 */
const requiredElement = (id) =>
  /** @type {HTMLElement} */ (document.getElementById(id));

const wall = requiredElement("wall");
// The wall's lost-prompts section (crash-recovery visibility — see
// renderLostPrompts). Managed there; null when no prompts are unrecovered.
let lostPromptsEl = /** @type {HTMLElement|null} */ (null);
const childrenBody = /** @type {HTMLElement} */ (
  document.querySelector("#children tbody")
);
const connBadge = requiredElement("conn");
const dirChips = requiredElement("dirChips");
const focusOverlay = requiredElement("focusOverlay");
const detailPane = requiredElement("detailPane");
const detailTitle = requiredElement("detailTitle");
const detailBadges = requiredElement("detailBadges");
const memberNotice = requiredElement("memberNotice");
const controlsEl = requiredElement("controls");
const slashWrap = requiredElement("slashWrap");
const slashBtn = /** @type {HTMLButtonElement} */ (requiredElement("slashBtn"));
const slashPanel = requiredElement("slashPanel");
const slashSearch = /** @type {HTMLInputElement} */ (
  requiredElement("slashSearch")
);
const slashList = requiredElement("slashList");
const subagentListEl = requiredElement("subagentList");
const waitingNote = requiredElement("waitingNote");
const historyNote = requiredElement("historyNote");
const entriesEl = requiredElement("entries");
const composer = requiredElement("composer");
const composerMode = requiredElement("composerMode");
const composerModeSelect = /** @type {HTMLSelectElement} */ (
  requiredElement("composerModeSelect")
);
const composerInput = /** @type {HTMLTextAreaElement} */ (
  requiredElement("composerInput")
);
const composerError = requiredElement("composerError");
const sendBtn = /** @type {HTMLButtonElement} */ (requiredElement("sendBtn"));

// Workflows (topbar section + run dialog + child-pane run-status strip —
// see the "Workflows" section at the bottom of this file).
const wfDirSel = /** @type {HTMLSelectElement} */ (requiredElement("wfDir"));
const wfDirCustom = /** @type {HTMLInputElement} */ (
  requiredElement("wfDirCustom")
);
const wfListBody = /** @type {HTMLElement} */ (
  document.querySelector("#wfList tbody")
);
const wfRunDialog = requiredElement("wfRunDialog");
const wfRunName = /** @type {HTMLInputElement} */ (
  requiredElement("wfRunName")
);
const wfRunDir = /** @type {HTMLInputElement} */ (requiredElement("wfRunDir"));
const wfRunArgs = /** @type {HTMLTextAreaElement} */ (
  requiredElement("wfRunArgs")
);
const wfRunArgsHint = requiredElement("wfRunArgsHint");
const wfRunError = requiredElement("wfRunError");
const workflowRunStrip = requiredElement("workflowRunStrip");
const delegationTranscriptOverlay = requiredElement(
  "delegationTranscriptOverlay",
);
const delegationTranscriptTitle = requiredElement("delegationTranscriptTitle");
const delegationTranscriptNotice = requiredElement(
  "delegationTranscriptNotice",
);
const delegationTranscriptEntries = requiredElement(
  "delegationTranscriptEntries",
);

requiredElement("delegationTranscriptClose").addEventListener("click", () =>
  closeDelegationTranscript(),
);

requiredElement("closeDetail").addEventListener("click", (e) => {
  e.preventDefault();
  closeDetail();
});

const ATTACHED_NOTICE =
  "Attached terminal (TUI) — slash commands (/…) can't be sent from the web UI. Run them in that terminal.";
const OWNER_NOTE =
  "This terminal owns the web UI. In-browser controls act on its session; prompt it in its terminal (or spawn a child below).";
const WEBRPC_NOTE =
  "Web-UI child (web-rpc) — transcript only; the TUI composer/controls don't apply. Drive it from the Web-UI children table below.";

// ── state ──────────────────────────────────────────────────────────────────
// ONE object for all mutable module state. The file used ~20 flat `let`
// globals whose cross-loop invariants were held only by loop ordering +
// comments; grouping them under `state` makes "what is mutable" one
// glanceable block. DOM element refs and true constants (caps, keys)
// deliberately stay module-level — they are not state.
const state = {
  // fleet snapshot (last fleet.update frame)
  lastSnapshot: /** @type {any} */ (null),
  lastOwnerPid: /** @type {any} */ (null),
  // web-UI children table
  lastChildren: /** @type {any[]} */ ([]),
  allowedDirs: /** @type {any[]} */ ([]),
  // render signature of the last built #children rows (no-op poll skip —
  // see renderChildren; a rebuild also re-applies expanded stderr <details>)
  childrenSig: "",
  childrenPollSeq: 0,
  childrenPollLatest: /** @type {any} */ (null),
  // focus overlay pane: null | {kind:"member", pid, member}
  //               | {kind:"child", id, child}
  openPane: /** @type {any} */ (null),
  // Nested subagent focus: when a subagent (listed under its parent in the
  // focused overlay) is opened, remember the parent pid so ← / Esc steps
  // back to the parent screen (one level).
  focusParentPid: /** @type {any} */ (null),
  // child-pane transcript poll (cursor + adaptive cadence)
  seenIds: /** @type {Set<any>} */ (new Set()),
  childSince: /** @type {any} */ (null),
  childIdlePolls: 0,
  childSinceGuard: false,
  // Render key of the last built #extPrompt (see pollChildExt): the DOM is
  // rebuilt only when the rendered request actually changed, so a typed
  // free-text answer survives the 2.5 s poll. Reset whenever the pane is
  // torn down / re-opened (openPaneBase clears entriesEl).
  extRenderedKey: "",
  childPollMs: 2000,
  childEntriesTimer: /** @type {any} */ (null),
  childExtTimer: /** @type {any} */ (null),
  // wall (CCTV): live tail buffer per member pid — drives each card's mini
  // transcript. Filled by SSE `entry` frames and seeded from the `tail`
  // op's history on first tail / reconnect. Capped per member (bounded
  // memory).
  tailBuf: /** @type {Map<any, any>} */ (new Map()), // pid -> [entry, …] (capped)
  // pids we have POSTed `tail` for (bounded — see renderFleet hysteresis)
  tailingPids: /** @type {Set<any>} */ (new Set()),
  wallCards: /** @type {Map<any, any>} */ (new Map()), // pid -> card element
  // Last rendered lost-prompts signature (1 Hz no-op diff — see
  // renderLostPrompts).
  lostPromptsSig: "",
  // Tail-cap ranking: pid -> most-recent SSE `entry` seq. Untailed
  // members keep their last-known buffer (the card shows stale-but-real
  // content).
  wallActivity: /** @type {Map<any, any>} */ (new Map()), // pid -> last-activity seq
  activitySeq: 0,
  // Render signatures (no-op frame skip): pid -> last rendered card HTML
  // signature (see cardSigOf); pid -> last rendered mini-line join (see
  // renderMini); key-field join of the focused parent's subagent list
  // (see renderSubagentList).
  cardSig: /** @type {Map<any, any>} */ (new Map()),
  miniSig: /** @type {Map<any, any>} */ (new Map()),
  subListSig: "",
  // SSE stream + one-shot ticket bookkeeping (see openSse). sseRetry* are
  // the non-401 stream_ticket backoff (base 2500 ms, ×2, capped 30 s).
  sse: /** @type {any} */ (null),
  sseGen: 0,
  sseRetryDelay: 0,
  sseRetryTimer: /** @type {any} */ (null),
  // slash drop-down palette (the filtered list for keyboard selection —
  // state does not live on DOM nodes)
  slashCommands: /** @type {any[]} */ ([]),
  slashTarget: /** @type {any} */ (null),
  slashChildId: /** @type {any} */ (null),
  slashIndex: -1,
  slashItems: /** @type {any[]} */ ([]),
  // spawn/resume dialog: keystroke-debounced session picker (see
  // loadResumeSessions — the seq guard drops out-of-order responses)
  resumeSeq: 0,
  resumeTimer: /** @type {any} */ (null),
  // Workflows (see the "Workflows" section at the bottom of this file):
  // wfRuns — childId → {name, cwd}. Populated by this tab's Run dialog and
  // recovered from durable marker commandArgs/cwd for existing children
  // after a reload or when opening another tab's child.
  // wfTimer — the 1 s workflow.status poll for the open child pane.
  // wfDocs — `${cwd}|${name}` → workflow doc (node ids/types for the
  // run-status strip rows; cached so the 1 s poll doesn't re-fetch).
  wfRuns: /** @type {Map<any, any>} */ (new Map()),
  // Marker identities rejected after a child/session identity change. The
  // value is a runId/sessionId key; a genuinely new marker clears it.
  wfMarkerReject: /** @type {Map<any, any>} */ (new Map()),
  wfTimer: /** @type {any} */ (null),
  wfOptionalProbe: false,
  wfDocs: /** @type {Map<any, any>} */ (new Map()),
  wfDocPending: /** @type {Map<any, any>} */ (new Map()),
  wfDocEpoch: 0,
  wfDocVersions: /** @type {Map<any, any>} */ (new Map()),
  wfPollId: 0,
  wfPollChild: /** @type {any} */ (null),
  wfPollInFlight: /** @type {Map<any, any>} */ (new Map()),
  wfPollRequestSeq: 0,
  wfPollStopped: true,
  wfPollMs: 1000,
  wfRunPending: false,
  wfRunOpenError: false,
  wfRunDialogSeq: 0,
  wfRunRequestSeq: 0,
  wfListSig: "",
  wfDirSig: "",
  wfCustomTimer: /** @type {any} */ (null),
  // wfNoRunStreak / wfSlowPolling — no-run backoff for the run-status
  // strip: after 3 consecutive workflow.status polls with no run the 1 s
  // cadence is pointless (the marker appears only when the run first
  // writes state.json) → the interval drops to 5 s; a detected run resets
  // the streak and (if on the slow cadence) restores 1 s.
  wfNoRunStreak: 0,
  wfSlowPolling: false,
  // wfListAt — epoch ms the last loadWorkflows() started (the 2.5 s
  // children tick may auto-list only when this is ≥10 s old; manual
  // triggers bypass the gate).
  wfListAt: 0,
  wfListRequestSeq: 0,
  wfListInFlight: /** @type {any} */ (null),
  wfListInFlightCwd: /** @type {any} */ (null),
  // Delegated pipeline/workflow transcript overlay. It is independent of
  // openPane so the workflow child keeps polling underneath it.
  delegationTranscriptTimer: /** @type {any} */ (null),
  delegationTranscriptSeq: 0,
  delegationTranscriptPaths: /** @type {any[]} */ ([]),
  delegationTranscriptTitleText: "",
  delegationTranscriptNode: /** @type {any} */ (null),
  // page-level one-shots
  authPromptOpen: false,
  toastTimer: /** @type {any} */ (null),
  // trust-model banner (see updateTrustBanner): a 401 is positive proof the
  // server HAS a password set, so it retires the banner for the tab's life.
  auth401Seen: false,
  // serverPasswordSet: null = not yet known, true/false = the server's
  // authoritative bit from the stream_ticket mint (see updateTrustBanner).
  serverPasswordSet: /** @type {any} */ (null),
  // Dismissal is in-memory only (per tab, no storage): a reload re-shows
  // the banner — the warning re-asserts itself on every fresh visit.
  trustBannerDismissed: false,
};
// Hard cap on transcript <div class="entry"> nodes kept in the DOM (see
// appendEntry trimming). Full history stays in the session file.
const MAX_DOM_ENTRIES = 300;
// The 2.5 s children tick may auto-issue workflow.list only when the last
// list is ≥ this old (or the dir allowlist just changed — a real event).
// Workflow files are usually touched from the editor, not this tab, so a
// 10 s freshness window is plenty; manual triggers are always immediate.
const WF_LIST_AUTOMS = 10000;

// ── wall (CCTV) caps ─────────────────────────────────────────────────────────
// Live tail buffer cap per member pid (bounded memory).
const TAIL_BUF_CAP = 200;

/** Append an entry to a member's per-pid wall buffer (capped at
 *  TAIL_BUF_CAP). De-dupes by entry id: a same-path session-file rewrite
 *  re-sends tail frames the buffer already holds, and a raw push would
 *  duplicate the line in the mini transcript. A re-sent id REPLACES the
 *  earlier copy in place (the rewrite can carry updated content, e.g. a
 *  completed assistant message) — order is preserved, nothing after it is
 *  dropped. Id-less entries can't be de-duped and are appended as-is. */
function pushTailEntry(/** @type {any} */ pid, /** @type {any} */ entry) {
  let buf = state.tailBuf.get(pid);
  if (!buf) {
    buf = [];
    state.tailBuf.set(pid, buf);
  }
  if (typeof entry?.id === "string") {
    for (let i = buf.length - 1; i >= 0; i--) {
      const e = buf[i];
      if (typeof e?.id === "string" && e.id === entry.id) {
        buf[i] = entry; // content update in place (rewrite re-send)
        return;
      }
    }
  }
  buf.push(entry);
  if (buf.length > TAIL_BUF_CAP) buf.splice(0, buf.length - TAIL_BUF_CAP);
}
// Wall cap on concurrent tails: the wall tails at most MAX_WALL_TAILS
// members at once ("12 + focused pane" — the focused pane is exempt, so
// up to 13 concurrent tails). Each concurrent tail is an SSE stream + a
// server-side watcher, so the cap bounds both. Admission at the boundary
// is hysteresis-gated (see computeTailSet).
const MAX_WALL_TAILS = 12;
const WALL_TAIL_HYSTERESIS = 2;

// esc() comes from esc.js (loaded as a module script before this file —
// see index.html): attribute-safe HTML escaping, unit-tested in esc.test.ts.
function shortCwd(/** @type {any} */ p) {
  if (!p) return "";
  return p.length > 48 ? "…" + p.slice(-47) : p;
}

// ── auth (shared-machine password, /web-ui-password) ────────────────────────
// Server-side salted PBKDF2 verification. The browser NEVER stores the raw
// password — not in sessionStorage, not in localStorage, nowhere that
// outlives a single request. Why so strict: sessionStorage is readable by
// any same-origin script (an XSS in this bundle would harvest the raw
// password for the tab's whole life) and by any local process that can
// read browser state; and the raw password is the credential that
// (re-)arms the LAN bind, so its browser-side copy must be as short-lived
// as possible. It now exists only as a local variable inside the auth
// prompt's submit (see showAuthPrompt), alive for the duration of one
// fetch.
// The durable browser-side credential is instead the HttpOnly `webui_session`
// cookie the SERVER sets when a password check passes: JavaScript cannot
// read it, fetch attaches it automatically (same-origin), and it dies with
// the server-side TTL (12 h), a password rotation, or any 401 (the server
// clears it). The header form is still accepted server-side (curl, scripts).
// Routine ops carry NO credential header at all (see postOp): the password
// exists only as a local variable inside the auth prompt's submit, alive
// for the duration of one fetch and unrecoverable after it.
try {
  // One-shot upgrade cleanup: builds before this change kept the RAW
  // password in sessionStorage under this key. Nothing reads it anymore —
  // wipe the residue so upgrading does not leave the credential sitting in
  // the browser until the tab closes.
  sessionStorage.removeItem("webuiAuthPassword");
} catch {
  /* storage unavailable — nothing was ever written by this build anyway */
}

async function postOp(/** @type {any} */ body) {
  const headers = { "Content-Type": "application/json" };
  // Routine ops carry no credential: the HttpOnly session cookie (sent
  // automatically on same-origin fetches) authenticates an authed browser;
  // the raw password rides ONLY the one-shot handshake in showAuthPrompt.
  const res = await fetch("/api/ops", {
    method: "POST",
    credentials: "same-origin",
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
    // Bad/absent credential. Nothing to clear client-side (we never stored
    // one; the SERVER expires its cookie on 401) — surface the password
    // prompt (re-entrant 401s are guarded inside showAuthPrompt).
    // A 401 is proof the server HAS a password set: the "not
    // password-protected" banner can no longer be true for this tab.
    state.auth401Seen = true;
    updateTrustBanner();
    showAuthPrompt(out.error || "password required");
  }
  if (!res.ok && !out.ok) out.error = out.error || `HTTP ${res.status}`;
  // Expose the HTTP status so callers can branch on it (the SSE ticket
  // retry in openSse distinguishes 401 — the auth prompt owns recovery —
  // from 429/5xx — which get a backoff retry). Additive: existing callers
  // only read ok/error fields.
  out.status = res.status;
  return out;
}

// ── trust-model banner (no-password dashboard) ────────────────────────────
// The trust model comes from the SERVER, not from guesswork: every boot
// mints a stream ticket (openSse) and the mint response carries
// `passwordSet` — the authoritative "is a password in use" bit (reachable
// only when the API is open or already authenticated, so it leaks nothing
// a 401-probe could not reveal). Until that answer arrives the banner stays
// hidden (the ticket round-trip is a few ms; showing-then-hiding would
// flash a false alarm on protected dashboards). A 401 is equally proof a
// password exists (or the fail-closed malformed-record case), so it retires
// the banner too. Dismissal is per-tab in-memory
// (state.trustBannerDismissed); a reload re-shows the banner.
const trustBanner = requiredElement("trustBanner");
requiredElement("trustBannerClose").addEventListener("click", () => {
  state.trustBannerDismissed = true;
  updateTrustBanner();
});
function authInUse() {
  return state.serverPasswordSet === true || state.auth401Seen;
}
function updateTrustBanner() {
  // Unknown (no mint answer yet, no 401) → stay hidden: an unverified
  // "not protected" alarm that immediately self-cancels is noise; the
  // truth arrives with the first stream_ticket mint (openSse) or a 401.
  const hide =
    state.serverPasswordSet === null ||
    authInUse() ||
    state.trustBannerDismissed;
  trustBanner.classList.toggle("hidden", hide);
}

// Stable render-signature join: every no-op-diff site (card, mini, children
// table, subagent list) builds its signature with this ONE helper so the
// "what makes a frame a no-op" rule is uniform. Fields are stringified with
// null/undefined → ""; \u0000 is the separator (it cannot appear in the
// string fields these sites feed it). Call sites keep their own field lists.
function sig(/** @type {any[]} */ ...fields) {
  return fields.map((v) => String(v ?? "")).join("\u0000");
}

// ── wall (CCTV) ───────────────────────────────────────────────────────────
// One live "screen" card per standalone fleet member. Subagent members
// group under their parent card (⌁N sub badge) when the parent is in the
// snapshot; a subagent whose parent is absent (or parentPid unresolvable)
// degrades to a standalone card with a `subagent` badge.
/** Wall lifecycle transition #1 — a member is GONE (left the snapshot /
 *  died). ONE place per lifecycle transition: drop the card (if any), the
 *  tail, the per-pid buffer, the render signatures, and the activity rank.
 *  Tailed pids are untail'd (the server's tailer also drops dead pids, but
 *  our POSTed tail set must not leak them). Idempotent — safe to call for
 *  carded AND cardless (subagent) pids. */
function reapWall(/** @type {any} */ pid) {
  const el = state.wallCards.get(pid);
  if (el) {
    el.remove();
    state.wallCards.delete(pid);
  }
  state.tailBuf.delete(pid);
  state.cardSig.delete(pid);
  state.miniSig.delete(pid);
  state.wallActivity.delete(pid);
  if (state.tailingPids.delete(pid))
    postOp({ op: "untail", pid }).catch(() => {});
}

/** Wall lifecycle transition #2 — cap eviction (tail-only, see the
 *  hysteresis rule in renderFleet). The card and its last-known buffer
 *  SURVIVE (the screen keeps its last mini transcript); only the live tail
 *  and the activity rank go. */
function retireWall(/** @type {any} */ pid) {
  state.wallActivity.delete(pid);
  if (state.tailingPids.delete(pid))
    postOp({ op: "untail", pid }).catch(() => {});
}

/** PURE wall tail-cap admission policy (no DOM, no state mutation) — the
 *  single source of the tail-set rules, unit-tested directly:
 *  1. a member that HAS a tail is never evicted by re-ranking alone — its
 *     tail is surrendered only when it leaves the snapshot (reapWall) or
 *     when a slot must be freed for a qualifying admission (LRU-first);
 *  2. an UNTAILED member is admitted while a slot is free, or once it
 *     ranks comfortably INSIDE the cap (rank < MAX_WALL_TAILS −
 *     WALL_TAIL_HYSTERESIS). A member sitting AT the boundary does not
 *     earn a tail on one lucky entry — without that gap, two members
 *     trading the last slot flap untail→tail on every poll (one entry
 *     jumps them to rank 0; the next member's entry jumps them back).
 *  Consequence: a boundary pair converges in ≤1 admission per member,
 *  then the tail set is stable across the oscillation (no POST churn, no
 *  server-side watcher re-creation). The focused pane is EXEMPT: it
 *  stays tailed even when the cap is full — up to MAX_WALL_TAILS + 1
 *  concurrent tails ("12 + focused pane"). Untailed members keep their
 *  last-known buffer (the card shows stale-but-real content).
 *  @returns {Set<number>} the new tail set. */
function computeTailSet(
  /** @type {any} */ members,
  /** @type {any} */ currentTails,
  /** @type {any} */ activitySeq,
  /** @type {any} */ focusedPid,
) {
  // Ranked most-recently-active first; the sort is stable, so snapshot
  // order breaks ties.
  const ranked = members
    .map((/** @type {any} */ m) => ({
      pid: m.pid,
      act: activitySeq.get(m.pid) || 0,
    }))
    .sort((/** @type {any} */ a, /** @type {any} */ b) => b.act - a.act);
  const next = new Set(currentTails);
  // The focused pane must stay live even if it was never tailed:
  // register it up front (openMember also tails; this covers the gap).
  if (focusedPid !== null) next.add(focusedPid);
  for (let i = 0; i < ranked.length; i++) {
    const { pid } = ranked[i];
    if (next.has(pid)) continue; // rule 1: never evicted by re-ranking
    const freeSlot = next.size < MAX_WALL_TAILS;
    const comfortable = i < MAX_WALL_TAILS - WALL_TAIL_HYSTERESIS;
    if (!freeSlot && !comfortable) continue; // boundary member: no tail
    if (!freeSlot) {
      // Qualifying admission with the cap full: free ONE slot, LRU tailed
      // member first (the focused pid is exempt — its pane must stay
      // live). Ranked iterates best-first, so the last tailed pid seen
      // is the LRU.
      let victim = null;
      for (const { pid: p } of ranked) {
        if (next.has(p) && p !== focusedPid) victim = p;
      }
      if (victim === null) break; // only the focused pid is tailed
      next.delete(victim);
    }
    next.add(pid);
  }
  return next;
}

function renderFleet(/** @type {any} */ snap) {
  state.lastOwnerPid = snap.owner ? snap.owner.pid : null;
  const members = snap.members || [];
  const memberPids = new Set(members.map((/** @type {any} */ m) => m.pid));
  // Subagent → parent grouping (parent must be a live member in this
  // snap).
  //
  // ⚠ parentPid is DISPLAY-ONLY grouping data and is semantically
  // OVERLOADED: for web-UI children it is the OWNER RUNTIME's pid, while
  // for subagents it is the GRANDPARENT pid (subagent runtime → its
  // launcher → the parent runtime, resolved best-effort server-side). The
  // two meanings differ and the value can be stale — it must NEVER be used
  // for liveness/kill decisions (no abort/quit/untail keyed off it).
  const subByParent = new Map(); // parentPid -> [member]
  const isGrouped = (/** @type {any} */ m) =>
    m.subagent && m.parentPid && memberPids.has(m.parentPid);
  for (const m of members) {
    if (isGrouped(m)) {
      const arr = subByParent.get(m.parentPid) || [];
      arr.push(m);
      subByParent.set(m.parentPid, arr);
    }
  }
  // Reap: members gone from the snapshot (card + tail + buffer +
  // signatures in ONE place — see reapWall). This also reaps subagent
  // tails: a grouped subagent has no card, so only the union of carded and
  // tailed pids sees it.
  for (const pid of [...state.wallCards.keys(), ...state.tailingPids]) {
    if (!memberPids.has(pid)) reapWall(pid);
  }
  // One card per standalone member.
  const danger = dangerByMemberPid(snap.dangerous);
  for (const m of members) {
    if (isGrouped(m)) continue;
    upsertCard(m, subByParent.get(m.pid) || [], danger.get(m.pid));
  }
  if (state.wallCards.size === 0) {
    wall.innerHTML = '<div class="wall-empty muted">no members yet</div>';
  }
  // Lost-while-queued prompts (dead owner pids): rendered AFTER the
  // wall-empty reset above, so an empty fleet still shows the section.
  renderLostPrompts(snap.lostPrompts);
  // Auto-tail live members — BOUNDED (12 + focused pane; hysteresis at
  // the boundary — see computeTailSet). Every concurrent tail is an SSE
  // stream + a server-side watcher, so an unbounded fleet multiplies both.
  const focusedPid = isMemberOpen() ? state.openPane.pid : null;
  const desired = computeTailSet(
    members,
    state.tailingPids,
    state.wallActivity,
    focusedPid,
  );
  // Admit: pids the policy wants tailed that we are not tailing yet.
  for (const pid of desired) {
    if (!state.tailingPids.has(pid)) {
      state.tailingPids.add(pid);
      void postTail(pid, { forWall: true });
    }
  }
  // Evict: pids we tail that the policy dropped (cap victim — the card
  // and its last-known buffer survive; see retireWall).
  for (const pid of [...state.tailingPids]) {
    if (!desired.has(pid)) retireWall(pid);
  }
  renderDirChips();
  if (isMemberOpen() && !memberPids.has(state.openPane.pid)) {
    closeDetail();
    return;
  }
}

function renderLostPrompts(/** @type {any} */ lost) {
  // Crash-recovery visibility (plans/pending-prompt-outbox.md): prompts
  // that were QUEUED for a concurrency slot when their process crashed
  // and have not been recovered yet (dead owner pid in the shared
  // pending-prompt outbox). This is the operator path — the TUI's
  // session_start handler owns restore-to-editor; here the operator can
  // at least READ/re-copy a lost prompt when no TUI reopens the session.
  // Rendered as a non-interactive card (NO data-pid — the wall's pid-keyed
  // diff/reap never touches it), only while non-empty, updated only when
  // the signature changes (the 1 Hz no-op discipline of upsertCard).
  const has = Array.isArray(lost) && lost.length > 0;
  if (!has) {
    if (lostPromptsEl) {
      lostPromptsEl.remove();
      lostPromptsEl = null;
    }
    state.lostPromptsSig = "";
    return;
  }
  const sig = JSON.stringify(
    lost.map((e) => [e.pid, e.submittedAt, e.sessionFile, e.prompt.length]),
  );
  if (
    lostPromptsEl &&
    lostPromptsEl.isConnected &&
    sig === state.lostPromptsSig
  ) {
    return; // identical frame: keep the DOM untouched
  }
  state.lostPromptsSig = sig;
  if (!lostPromptsEl || !lostPromptsEl.isConnected) {
    lostPromptsEl = document.createElement("article");
    lostPromptsEl.className = "card lost-prompts";
    wall.insertBefore(lostPromptsEl, wall.firstChild);
  }
  const rows = lost
    .map((e) => {
      const when = new Date(e.submittedAt).toLocaleTimeString();
      const where = e.sessionFile ? ` · ${esc(shortCwd(e.sessionFile))}` : "";
      return (
        `<details class="lost-prompt-item">` +
        `<summary>lost queued prompt — pid ${esc(String(e.pid))} · ${esc(when)}${where}</summary>` +
        `<pre>${esc(e.prompt)}</pre>` +
        `</details>`
      );
    })
    .join("");
  lostPromptsEl.innerHTML =
    `<span class="card-title lost-prompts-title">` +
    `${lost.length === 1 ? "queued prompt lost to a crash" : `queued prompts lost to a crash (${lost.length})`}` +
    `</span>` +
    `<div class="lost-prompts-hint muted">` +
    `these prompts were waiting for a concurrency slot when their process died. reopen their session in the TUI to restore the text to the editor, or copy it from here.` +
    `</div>` +
    rows;
}

/** Index the snapshot's dangerous-call flags by member pid. The store is
 *  per-SESSION (keyed by sessionId); the badge belongs to the member CARD
 *  (the marking process). One record per pid is the norm; if a pid owns
 *  several records (a session switch leaves the old-session record until
 *  its TTL), the counts sum and the newest lastSeen's decision wins. */
function dangerByMemberPid(/** @type {any} */ dangerous) {
  const byPid = new Map();
  for (const r of dangerous || []) {
    if (!r || typeof r.pid !== "number" || !(r.count > 0)) continue;
    const cur = byPid.get(r.pid);
    if (!cur) {
      byPid.set(r.pid, {
        count: r.count,
        lastDecision: r.lastDecision,
        lastCommand: r.lastCommand,
        lastSeen: r.lastSeen,
      });
    } else {
      cur.count += r.count;
      if (String(r.lastSeen) > String(cur.lastSeen ?? "")) {
        cur.lastDecision = r.lastDecision;
        cur.lastCommand = r.lastCommand;
        cur.lastSeen = r.lastSeen;
      }
    }
  }
  return byPid;
}

/** This member's danger badge markup ("" when unflagged). A red ⚠ +
 *  count on the wall card; hover reveals the last dangerous command and
 *  its outcome. Present for ANY outcome — approved, auto-allowed, denied. */
function dangerBadgeHtml(/** @type {any} */ d) {
  if (!d || !(d.count > 0)) return "";
  const tip =
    `dangerous-scope call (last: ${d.lastDecision || "unknown"}) — ` +
    (d.lastCommand || "command not recorded");
  return `<span class="badge danger" title="${esc(tip)}">⚠${d.count}</span>`;
}

/** This member's dangerous record from the last fleet snapshot (null when
 *  unflagged). Same pid→record fold as the wall cards (see
 *  dangerByMemberPid). */
function dangerForMemberPid(/** @type {any} */ pid) {
  return dangerByMemberPid(state.lastSnapshot?.dangerous).get(pid) ?? null;
}

function cardTitle(/** @type {any} */ m) {
  if (m.sessionName) return m.sessionName;
  const base = (m.cwd || "")
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .filter(Boolean)
    .pop();
  return base || String(m.pid);
}

function upsertCard(
  /** @type {any} */ m,
  /** @type {any} */ subs,
  /** @type {any} */ danger,
) {
  const isOwner = state.lastOwnerPid !== null && m.pid === state.lastOwnerPid;
  let el = state.wallCards.get(m.pid);
  if (!el) {
    el = document.createElement("article");
    el.className = "card";
    /** @type {HTMLElement} */ (el).dataset.pid = String(m.pid);
    // Re-look up the member at click time (the closure's `m` goes stale
    // on every fleet.update).
    el.addEventListener("click", () => {
      const cur = (state.lastSnapshot?.members || []).find(
        (/** @type {any} */ x) => x.pid === m.pid,
      );
      if (cur) openMember(cur);
    });
    wall.appendChild(el);
    state.wallCards.set(m.pid, el);
  }
  const empty = wall.querySelector(".wall-empty");
  if (empty) empty.remove();
  // fleet.update runs at 1 Hz and most frames change nothing: diff the
  // key fields (title/badges/state + mini lines) and skip both the
  // innerHTML rebuild and the mini re-render when nothing rendered
  // differently. (`.selected` is managed by openMember/closeDetail, so
  // skipping the toggle on a no-op frame is safe.)
  const sig = cardSigOf(m, subs, isOwner, danger);
  if (state.cardSig.get(m.pid) === sig) return;
  state.cardSig.set(m.pid, sig);
  const stateHtml = m.slotHeld
    ? '<span class="state-running">running</span>'
    : m.slotDegraded
      ? '<span class="state-degraded" title="a run started without a slot (uncounted against the cap)">uncounted</span>'
      : '<span class="state-idle">idle</span>';
  const badges =
    (isOwner ? '<span class="badge owner">owner</span>' : "") +
    (m.subagent ? '<span class="badge subagent">subagent</span>' : "") +
    dangerBadgeHtml(danger) +
    (subs.length
      ? `<span class="badge subcount" title="subagents running under this screen">⌁${subs.length} sub</span>`
      : "");
  el.innerHTML =
    `<div class="card-head">` +
    `<span class="card-title">${esc(cardTitle(m))}</span>` +
    `<span class="card-pid muted">pid ${esc(String(m.pid))}</span>` +
    `</div>` +
    `<div class="card-badges">${badges}${stateHtml}</div>` +
    `<div class="mini"></div>`;
  el.classList.toggle("selected", isMemberOpen(m.pid));
  // The innerHTML rebuild above wiped the .mini node: drop the cached mini
  // signature so the renderMini below re-populates it (otherwise the no-op
  // skip would leave a freshly rebuilt card with an empty mini).
  state.miniSig.delete(m.pid);
  renderMini(m.pid);
}

/** Signature of everything a card renders (title, badges, state, mini
 *  lines) — the fleet.update no-op check (see upsertCard). */
function cardSigOf(
  /** @type {any} */ m,
  /** @type {any} */ subs,
  /** @type {any} */ isOwner,
  /** @type {any} */ danger,
) {
  const stateHtml = m.slotHeld ? "r" : m.slotDegraded ? "d" : "i";
  return sig(
    cardTitle(m),
    isOwner ? "o" : "",
    m.subagent ? "s" : "",
    subs.length,
    danger ? `\u26a0${danger.count}:${danger.lastDecision ?? ""}` : "",
    stateHtml,
    miniLines(m.pid).join("\u0000"),
  );
}

/** Mini transcript lines: last ~6 buffered entries, one truncated line
 *  each. Shared by renderMini (DOM) and cardSigOf (no-op diff). */
function miniLines(/** @type {any} */ pid) {
  return (state.tailBuf.get(pid) || [])
    .slice(-6)
    .map((/** @type {any} */ e) => {
      if (!e || typeof e !== "object") return "";
      if (e.type === "message" && e.message) {
        const role = e.message.role;
        const prefix =
          role === "user" ? "you: " : role === "assistant" ? "› " : "";
        return prefix + firstLine(contentText(e.message.content));
      }
      if (e.type === "model_change")
        return "model: " + (e.model || e.modelId || "changed");
      if (e.type === "thinking_level_change")
        return "thinking: " + (e.thinkingLevel ?? "changed");
      if (e.type === "compaction") return "— context compacted —";
      if (e.type === "custom_message" && e.message)
        return firstLine(contentText(e.message.content));
      return "";
    })
    .filter(Boolean);
}

/** Render the card's mini transcript from the tail buffer. No-op frame
 *  skip (same treatment as the card signature): the join of the rendered
 *  lines is cached per pid — an entry frame that doesn't change the
 *  visible mini (e.g. a non-message entry type) leaves the .line nodes
 *  untouched, so node identity is stable across no-op frames. */
function renderMini(/** @type {any} */ pid) {
  const el = state.wallCards.get(pid);
  if (!el) return;
  const mini = el.querySelector(".mini");
  if (!mini) return;
  const lines = miniLines(pid);
  const sigStr = sig(...lines);
  if (state.miniSig.get(pid) === sigStr) return;
  state.miniSig.set(pid, sigStr);
  mini.textContent = "";
  if (!lines.length) {
    const d = document.createElement("div");
    d.className = "line muted";
    d.textContent = "…";
    mini.appendChild(d);
    return;
  }
  for (const ln of lines) {
    const d = document.createElement("div");
    d.className = "line";
    d.textContent = ln;
    mini.appendChild(d);
  }
}

/** First line of a (possibly multi-line) string, truncated for mini view. */
function firstLine(/** @type {any} */ s) {
  if (!s) return "";
  const i = s.indexOf("\n");
  const one = i >= 0 ? s.slice(0, i) : s;
  return one.length > 140 ? one.slice(0, 137) + "…" : one;
}

/** Fleet banner: allowlisted dirs as prefix chips (dir ↦ = everything
 *  under it is spawnable). */
function renderDirChips() {
  dirChips.innerHTML = (state.allowedDirs || [])
    .map(
      (d) =>
        `<span class="dir-chip" title="${esc(d)} — everything under it is a valid spawn dir">${esc(shortCwd(d))} ↦</span>`,
    )
    .join("");
}

function isMemberOpen(/** @type {any} */ pid = undefined) {
  return (
    state.openPane &&
    state.openPane.kind === "member" &&
    (pid === undefined || state.openPane.pid === pid)
  );
}
function isChildOpen(/** @type {any} */ id = undefined) {
  return Boolean(
    state.openPane &&
    state.openPane.kind === "child" &&
    (id === undefined || Number(state.openPane.id) === Number(id)),
  );
}

function renderChildren(/** @type {any} */ children) {
  if (!Array.isArray(children)) children = [];
  children = children.filter(
    (/** @type {any} */ c) => c && typeof c === "object",
  );
  reconcileWfChildren(children);
  state.lastChildren = children || [];
  // No-op frame skip (same treatment the wall cards got): the 2.5 s
  // children poll re-renders this table on every tick, and a rebuild would
  // (a) cost an innerHTML swap and (b) COLLAPSE any expanded
  // <details class="stderr-tail"> — the primary "why did the spawn die"
  // surface. A signature over the key fields (plus the selected row) skips
  // both when nothing rendered changed.
  const sig = childrenSig(state.lastChildren);
  if (sig === state.childrenSig) return;
  // A REAL rebuild is about to happen: record which rows have their stderr
  // <details> open so it can be re-applied after the innerHTML swap (rows
  // are in lastChildren order, so row index == child index).
  const openStderrIdx = [...childrenBody.querySelectorAll("tr")]
    .map((tr, i) => (tr.querySelector("details.stderr-tail[open]") ? i : -1))
    .filter((i) => i >= 0);
  const rows = state.lastChildren.map((c) => {
    // Dead children are NOT pane actions: the `dead-row` class drops the
    // pointer + hover affordance (style.css), the click handler below
    // refuses to open a pane for them, and the "dead (code N)" hint in the
    // state cell is the visible explanation. data-child is kept on every
    // row (row identity/diagnostics key on it).
    const isDead = c.status === "dead";
    const cls = isDead ? "dead-row" : isChildOpen(c.id) ? "selected" : "";
    // Diagnostics (spawn-failure visibility): a dead child shows its exit
    // code — or the signal when the owner recorded one (a signal kill has
    // no code, e.g. SIGKILL from the orphan reaper). exitSignal is surfaced
    // by the children op when present; older owners omit it → fall back to
    // the code. An expandable stderr tail rides along when the owner
    // captured one (non-zero exit with non-empty stderr — see
    // rpc-children.ts).
    let stateHtml;
    if (c.status === "ready") {
      stateHtml = '<span class="state-running">ready</span>';
    } else if (isDead) {
      const detail = c.exitSignal
        ? ` (${esc(String(c.exitSignal))})`
        : c.exitCode !== null && c.exitCode !== undefined
          ? ` (code ${esc(String(c.exitCode))})`
          : "";
      stateHtml =
        `<span class="state-idle">dead${detail}</span>` +
        (c.stderrTail
          ? `<details class="stderr-tail"><summary>stderr</summary><pre>${esc(c.stderrTail)}</pre></details>`
          : "");
    } else {
      stateHtml = `<span class="muted">${esc(c.status)}</span>`;
    }
    const pendingExt =
      c.pendingExt > 0
        ? ` <span class="badge">⏸ ${c.pendingExt} UI pending</span>`
        : "";
    // Workflow-launch badge: this tab spawned the child via a workflow run
    // (state.wfRuns) — its pane carries the live run-status strip.
    const wfBadge = state.wfRuns.has(Number(c.id))
      ? ` <span class="badge wf">wf</span>`
      : "";
    const session = c.sessionFile
      ? esc(shortCwd(c.sessionFile))
      : '<span class="muted">—</span>';
    return `<tr class="${cls}" data-child="${c.id}">
      <td>${esc(String(c.id))} <span class="muted">pid ${esc(String(c.pid))}</span></td>
      <td>${esc(shortCwd(c.cwd))}</td>
      <td>${stateHtml}${pendingExt}${wfBadge}</td>
      <td>${session}</td>
    </tr>`;
  });
  childrenBody.innerHTML = rows.length
    ? rows.join("")
    : '<tr class="muted"><td colspan="4">no web-UI children yet</td></tr>';
  // Re-apply the expanded stderr <details> across the rebuild.
  const trs = childrenBody.querySelectorAll("tr");
  for (const i of openStderrIdx) {
    const d = trs[i] && trs[i].querySelector("details.stderr-tail");
    if (d) {
      const details = /** @type {HTMLDetailsElement} */ (d);
      details.open = true;
    }
  }
  state.childrenSig = sig;
  if (
    isChildOpen() &&
    !state.lastChildren.some((c) => Number(c.id) === Number(state.openPane.id))
  ) {
    closeDetail();
  }
}

/** Signature of everything the children table renders (see
 *  renderChildren no-op skip): the key fields of every row, plus the
 *  selected child (its `selected` class is the one DOM state the table
 *  carries that isn't in the data). */
function childrenSig(/** @type {any} */ children) {
  return (
    children
      .map((/** @type {any} */ c) =>
        sig(
          c.id,
          c.pid,
          c.cwd,
          c.sessionFile,
          c.status,
          c.exitCode,
          c.exitSignal,
          c.stderrTail,
          c.pendingExt,
        ),
      )
      .join("\u0000") +
    "|" +
    (isChildOpen() ? String(state.openPane.id) : "") +
    "|wf:" +
    [...state.wfRuns.keys()].sort((a, b) => a - b).join(",")
  );
}

childrenBody.addEventListener("click", (e) => {
  const tr = /** @type {Element} */ (e.target).closest("tr[data-child]");
  if (!tr) return;
  const c = state.lastChildren.find(
    (x) =>
      Number(x.id) === Number(/** @type {HTMLElement} */ (tr).dataset.child),
  );
  // Dead-child spawn guard: a dead child's runtime is gone — a pane could
  // only show a frozen transcript, and its diagnostics (exit code +
  // stderr tail) live in the table row itself. Refuse to open the pane.
  if (!c || c.status === "dead") return;
  openChild(c);
});

// ── detail pane: header ────────────────────────────────────────────────────
function renderDetailHeader(
  /** @type {any} */ titleText,
  /** @type {any} */ badgesHtml,
  /** @type {any} */ notice,
  /** @type {any} */ noticeClass,
) {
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
  state.seenIds = new Set();
  state.childSince = null;
  state.childIdlePolls = 0;
  state.childSinceGuard = false;
  state.childPollMs = 2000;
  state.extRenderedKey = "";
  detailPane.classList.remove("hidden");
  focusOverlay.classList.remove("hidden");
  entriesEl.innerHTML = "";
  historyNote.classList.add("hidden");
  waitingNote.classList.add("hidden");
  composerError.textContent = "";
  composerInput.value = "";
  subagentListEl.classList.add("hidden");
  subagentListEl.innerHTML = "";
  state.subListSig = "";
}
function resetPaneSurfaces() {
  controlsEl.innerHTML = "";
  controlsEl.classList.add("hidden");
  slashWrap.classList.add("hidden");
  slashPanel.classList.add("hidden");
  state.slashCommands = [];
  composer.classList.add("hidden");
  composerMode.classList.add("hidden");
  workflowRunStrip.classList.add("hidden");
  workflowRunStrip.innerHTML = "";
  stopChildTimers();
}

function closeDetail() {
  stopChildTimers();
  // Nested subagent focus: ← / Esc steps BACK to the parent screen first
  // (one level of nesting), not all the way to the wall.
  if (state.focusParentPid !== null && isMemberOpen()) {
    const parent = (state.lastSnapshot?.members || []).find(
      (/** @type {any} */ x) => x.pid === state.focusParentPid,
    );
    if (parent) {
      state.focusParentPid = null;
      openMember(parent);
      return;
    }
  }
  state.focusParentPid = null;
  // No untail here: the wall keeps its own tail set (bounded — see
  // renderFleet; untail happens on member reap and cap eviction).
  // Closing the focus overlay must not stop the card's live tail.
  state.openPane = null;
  resetPaneSurfaces();
  focusOverlay.classList.add("hidden");
  document
    .querySelectorAll(".card.selected")
    .forEach((t) => t.classList.remove("selected"));
}

// ── member pane (owner / tui / subagent) ─────────────────────────────────
function openMember(/** @type {any} */ m) {
  stopChildTimers();
  // Nested subagent focus (set by the sub-row click before openMember)
  // is preserved; any non-subagent focus starts a fresh top level.
  if (!m.subagent) state.focusParentPid = null;
  state.openPane = { kind: "member", pid: m.pid, member: m };
  openPaneBase();
  resetPaneSurfaces();
  const isOwner = state.lastOwnerPid !== null && m.pid === state.lastOwnerPid;
  const isWebRpc = m.mode === "web-rpc";
  const parts = [];
  if (isOwner) parts.push('<span class="badge owner">owner</span>');
  if (m.subagent) parts.push('<span class="badge subagent">subagent</span>');
  if (isWebRpc) parts.push('<span class="badge child">web-rpc</span>');
  if (m.slotHeld) parts.push('<span class="badge running">running</span>');
  if (m.slotDegraded)
    parts.push(
      '<span class="badge degraded" title="concurrency degraded — a run started without a slot (uncounted against the cap)">uncounted</span>',
    );
  const danger = dangerForMemberPid(m.pid);
  if (danger) parts.push(dangerBadgeHtml(danger));
  if (!m.slotHeld && !m.slotDegraded)
    parts.push('<span class="badge idle">idle</span>');
  if (m.sessionName)
    parts.push(`<span class="badge">${esc(m.sessionName)}</span>`);
  const notice = isOwner
    ? OWNER_NOTE
    : m.subagent
      ? "Subagent (print mode) — transcript only; it has no attached terminal and can't be driven from the web UI."
      : isWebRpc
        ? WEBRPC_NOTE
        : ATTACHED_NOTICE;
  renderDetailHeader(
    `${m.pid} · ${shortCwd(m.cwd)}`,
    parts.join(" "),
    notice,
    isOwner ? "owner" : "",
  );
  // The focused pane must stay live even if the tail cap evicted this
  // member from the wall set: register it (renderFleet's cap pass keeps
  // the focused pid in the desired set while the pane is open).
  if (!state.tailingPids.has(m.pid)) state.tailingPids.add(m.pid);
  void postTail(m.pid, { forWall: true });
  renderSubagentList(m);
  // Subagents: transcript only (print mode — no ops poll, no composer).
  // Web-rpc children: transcript only too — their ops go through the
  // child_* ops (Web-UI children table), and the TUI composer/controls
  // would only resolve into the server's "web-rpc children use the
  // child_* ops" 400s, so don't render them at all.
  if (isOwner) {
    renderOwnerControls();
    void loadOwnerSlash();
  } else if (!m.subagent && !isWebRpc) {
    renderTuiControls(m.pid);
    composer.classList.remove("hidden");
    composerMode.classList.add("hidden");
  }
  // Mark the wall card as focused.
  document
    .querySelectorAll(".card.selected")
    .forEach((c) => c.classList.remove("selected"));
  const card = state.wallCards.get(m.pid);
  if (card) card.classList.add("selected");
}

/** Subagent sub-sessions under a focused parent member: each row opens
 *  that subagent's transcript in the SAME overlay (nested focus, one
 *  level — ← / Esc returns to the parent screen). */
function renderSubagentList(/** @type {any} */ m) {
  // ⚠ parentPid is DISPLAY-ONLY grouping (and semantically overloaded —
  // owner-runtime pid for web children, GRANDPARENT pid for subagents):
  // safe to match for grouping, never for liveness/kill decisions (see the
  // same warning at the renderFleet grouping site).
  const subs = (state.lastSnapshot?.members || []).filter(
    (/** @type {any} */ x) => x.subagent && x.parentPid === m.pid,
  );
  if (!subs.length) {
    state.subListSig = "";
    subagentListEl.classList.add("hidden");
    subagentListEl.innerHTML = "";
    return;
  }
  // The SSE `entry` handler calls this on EVERY frame from any non-focused
  // member, and most such frames don't change what the list shows (only a
  // sub's last-entry preview, its name, or the sub set itself do). A cheap
  // join-sig over those key fields skips the innerHTML rebuild on no-op
  // frames — chosen over a ~250 ms debounce because it is exact (a real
  // change renders immediately) and deterministic in tests.
  const rows = subs.map((/** @type {any} */ s) => {
    const buf = state.tailBuf.get(s.pid) || [];
    const last = buf[buf.length - 1];
    const preview = last
      ? firstLine(
          contentText(
            last.type === "message" && last.message ? last.message.content : "",
          ),
        )
      : "";
    return { s, preview };
  });
  const sigStr = rows
    .map((/** @type {any} */ { s, preview }) =>
      sig(s.pid, s.sessionName || "", preview),
    )
    .join("\u0000");
  if (sigStr === state.subListSig) return;
  state.subListSig = sigStr;
  subagentListEl.innerHTML =
    '<div class="ctl-title">Subagents (click to view)</div>' +
    rows
      .map((/** @type {any} */ { s, preview }) => {
        return (
          `<div class="sub-row" data-pid="${s.pid}" title="open this subagent's transcript">` +
          `<span class="sub-name">${esc(s.sessionName || shortCwd(s.sessionFile) || String(s.pid))}</span>` +
          `<span class="muted small">pid ${s.pid}</span>` +
          (preview
            ? `<span class="sub-preview muted">${esc(preview)}</span>`
            : "") +
          `</div>`
        );
      })
      .join("");
  subagentListEl.classList.remove("hidden");
  subagentListEl.querySelectorAll(".sub-row").forEach((row) => {
    row.addEventListener("click", () => {
      const s = (state.lastSnapshot?.members || []).find(
        (/** @type {any} */ x) =>
          x.pid === Number(/** @type {HTMLElement} */ (row).dataset.pid),
      );
      if (!s) return;
      state.focusParentPid = m.pid; // back returns to THIS parent screen
      openMember(s);
    });
  });
}

// Minimal controls for an attached TUI member: stop the current turn + compact
// (routed to that member's ops queue; index.ts applies them on its own ctx).
// Slash commands stay terminal-only for attached TUs (rule 6).
function renderTuiControls(/** @type {any} */ pid) {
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
      const op =
        /** @type {HTMLElement} */ (b).dataset.tctl === "abort"
          ? "abort"
          : "compact";
      postOp({ op, pid }).then((r) =>
        r.ok ? toast(op + " sent") : toast(r.error),
      );
    }),
  );
}

function postTail(
  /** @type {any} */ pid,
  opts = /** @type {{forWall?: boolean}} */ ({}),
) {
  return postOp({ op: "tail", pid })
    .then((res) => {
      // Wall buffer seed: on first tail / reconnect the history primes
      // the mini transcript. Only when the buffer is empty (re-tails after
      // a reconnect must not duplicate — live frames already appended).
      if (
        opts.forWall &&
        res.ok &&
        Array.isArray(res.history) &&
        res.history.length
      ) {
        let buf = state.tailBuf.get(pid);
        if (!buf) {
          buf = [];
          state.tailBuf.set(pid, buf);
        }
        if (buf.length === 0) {
          for (const entry of res.history) pushTailEntry(pid, entry);
          renderMini(pid);
        }
      }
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
function controlRow(
  /** @type {any} */ labelHtml,
  /** @type {any} */ widgetHtml,
) {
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
      b.addEventListener("click", () =>
        ownerAction(/** @type {HTMLElement} */ (b).dataset.ctl),
      ),
    );
}

async function loadOwnerModel() {
  const el = /** @type {HTMLSelectElement} */ (requiredElement("oc-model"));
  if (!el) return;
  const res = await postOp({ op: "owner_models" });
  if (!res.ok) {
    el.textContent = "models unavailable";
    return;
  }
  const opts = (res.models || [])
    .map((/** @type {any} */ m) => {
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
  requiredElement("oc-modelSel").addEventListener("change", (e) => {
    const [provider, id] = /** @type {HTMLSelectElement} */ (
      e.target
    ).value.split("|");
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
  const el = /** @type {HTMLSelectElement} */ (requiredElement("oc-thinking"));
  if (!el) return;
  const res = await postOp({ op: "owner_thinking" });
  if (!res.ok) {
    el.textContent = "thinking unavailable";
    return;
  }
  const opts = (res.levels || [])
    .map(
      (/** @type {any} */ l) =>
        `<option${l === res.level ? " selected" : ""}>${esc(l)}</option>`,
    )
    .join("");
  el.innerHTML = controlRow(
    "Thinking",
    `<select id="oc-thinkSel">${opts}</select>`,
  );
  requiredElement("oc-thinkSel").addEventListener("change", (e) => {
    postOp({
      op: "owner_control",
      name: "set_thinking",
      level: /** @type {HTMLSelectElement} */ (e.target).value,
    }).then((r) => {
      if (!r.ok) toast(r.error);
    });
  });
}

async function loadOwnerTools() {
  const el = requiredElement("oc-tools");
  if (!el) return;
  const res = await postOp({ op: "owner_tools" });
  if (!res.ok) {
    el.textContent = "tools unavailable";
    return;
  }
  const active = new Set(res.active || []);
  const boxes = (res.all || [])
    .filter((/** @type {any} */ t) => t && t.name)
    .map(
      (/** @type {any} */ t) =>
        `<label class="tool-chk"><input type="checkbox" value="${esc(t.name)}"${active.has(t.name) ? " checked" : ""} />${esc(t.name)}</label>`,
    )
    .join("");
  el.innerHTML = controlRow(
    "Tools",
    `<div class="tools-wrap">${boxes}<button id="oc-toolsApply" class="mini">apply</button></div>`,
  );
  requiredElement("oc-toolsApply").addEventListener("click", () => {
    const tools = Array.from(
      el.querySelectorAll("input[type=checkbox]:checked"),
    ).map((c) => /** @type {HTMLInputElement} */ (c).value);
    postOp({ op: "owner_control", name: "set_tools", tools }).then((r) => {
      if (!r.ok) toast(r.error);
      else void loadOwnerTools();
    });
  });
}

async function loadOwnerUsage() {
  const el = requiredElement("oc-usage");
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

function ownerAction(/** @type {any} */ name) {
  if (name === "rename") {
    const cur =
      state.openPane &&
      state.openPane.member &&
      state.openPane.member.sessionName
        ? state.openPane.member.sessionName
        : "";
    const v = prompt("Rename session:", cur);
    if (v === null) return;
    // The new name goes in its OWN field: `name` is the control discriminator
    // the server switches on (server.mjs owner_control), so a second `name`
    // here used to overwrite "rename" and the request always died with
    // "unknown control: <new session name>".
    postOp({
      op: "owner_control",
      name: "rename",
      sessionName: v.trim(),
    }).then((r) => (r.ok ? toast("renamed") : toast(r.error)));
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
// changes (state.childEntriesTimer is the shared timer var; state.childExtTimer — the
// extension-request poll — is untouched).
function childPollStep(/** @type {any} */ idle) {
  if (idle >= 8) return 15000;
  if (idle >= 3) return 5000;
  return 2000;
}
function onChildPollTick(/** @type {any} */ id) {
  void pollChildEntries(id).then((added) => {
    if (!isChildOpen(id)) return;
    state.childIdlePolls = added > 0 ? 0 : state.childIdlePolls + 1;
    const step = childPollStep(state.childIdlePolls);
    if (step === state.childPollMs) return;
    state.childPollMs = step;
    clearInterval(state.childEntriesTimer);
    state.childEntriesTimer = setInterval(() => {
      if (isChildOpen(id)) onChildPollTick(id);
    }, step);
  });
}

function openChild(/** @type {any} */ c) {
  stopChildTimers();
  state.openPane = { kind: "child", id: c.id, child: c };
  openPaneBase();
  resetPaneSurfaces();
  renderDetailHeader(
    `child ${c.id} · ${shortCwd(c.cwd)}`,
    `<span class="badge child">web-rpc</span> <span class="badge ${c.status === "ready" ? "running" : "idle"}">${esc(c.status)}</span>`,
    "Web-UI child (RPC) — full control below.",
    "",
  );
  // Probe every child pane. Children launched by this tab already have an
  // association; for an existing/reloaded child the marker's commandArgs +
  // cwd provide the fallback association below.
  startWfStrip(c.id, !state.wfRuns.has(c.id));
  renderChildControls(c);
  composer.classList.remove("hidden");
  composerMode.classList.remove("hidden");
  void loadChildSlash(c.id);
  void pollChildEntries(c.id);
  state.childEntriesTimer = setInterval(() => {
    if (isChildOpen(c.id)) onChildPollTick(c.id);
  }, state.childPollMs);
  state.childExtTimer = setInterval(() => {
    if (isChildOpen(c.id)) void pollChildExt(c.id);
  }, 2500);
}

function stopChildTimers() {
  if (state.childEntriesTimer) {
    clearInterval(state.childEntriesTimer);
    state.childEntriesTimer = null;
  }
  if (state.childExtTimer) {
    clearInterval(state.childExtTimer);
    state.childExtTimer = null;
  }
  stopWfStrip();
}

async function pollChildEntries(/** @type {any} */ id) {
  const body = /** @type {{op: string, id: any, since?: string}} */ ({
    op: "child_get_entries",
    id,
  });
  if (state.childSince !== null) body.since = state.childSince;
  let res = await postOp(body);
  if (!res.ok && state.childSince !== null) {
    // `since` id no longer exists — the child session was reset (/new,
    // resume, …). Clear the pane and re-fetch the full transcript once.
    // (The ext prompt host dies with entriesEl — drop the render key too.)
    entriesEl.innerHTML = "";
    state.seenIds = new Set();
    state.childSince = null;
    state.extRenderedKey = "";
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
    if (
      state.childSinceGuard &&
      entries.every((e) => typeof e.id !== "string")
    ) {
      // The FIRST id-less poll already appended this transcript and
      // latched state.childSinceGuard; the cursor can never advance, so every
      // later poll would just re-fetch the same window and duplicate each
      // node (id-only dedupe can't catch id-less entries). Append nothing
      // and report an honest 0 so the adaptive cadence can slow down.
      return 0;
    }
    for (const entry of entries)
      if (appendEntry(entry, { fromHistory: false })) added++;
    const last = entries[entries.length - 1];
    if (typeof last.id === "string") {
      state.childSince = last.id;
      state.childSinceGuard = false;
    } else if (
      !state.childSinceGuard &&
      entries.every((e) => typeof e.id !== "string")
    ) {
      // No ids at all: the cursor can't advance, so a full fetch once
      // (state.childSince = null) beats re-polling the same window forever.
      // The guard stops the follow-up id-less polls from re-appending
      // (early return above); it clears on a cursor advance.
      state.childSince = null;
      state.childSinceGuard = true;
    }
  }
  scrollIfNearBottom(false);
  return added;
}

function renderChildControls(/** @type {any} */ c) {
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
      b.addEventListener("click", () =>
        childAction(c.id, /** @type {HTMLElement} */ (b).dataset.cctl),
      ),
    );
}

async function loadChildModel(/** @type {any} */ id) {
  const el = /** @type {HTMLSelectElement} */ (requiredElement("cc-model"));
  if (!el) return;
  const res = await postOp({ op: "owner_models" });
  if (!res.ok) {
    el.textContent = "models unavailable";
    return;
  }
  const opts = (res.models || [])
    .map(
      (/** @type {any} */ m) =>
        `<option value="${esc(m.provider)}|${esc(m.id)}">${esc(m.provider)} / ${esc(m.id)}</option>`,
    )
    .join("");
  el.innerHTML = controlRow(
    "Set model",
    `<select id="cc-modelSel">${opts}</select>`,
  );
  requiredElement("cc-modelSel").addEventListener("change", (e) => {
    const [provider, modelId] = /** @type {HTMLSelectElement} */ (
      e.target
    ).value.split("|");
    postOp({ op: "child_set_model", id, provider, modelId }).then((r) => {
      if (!r.ok) toast(r.error);
      else {
        appendEntry({ type: "model_change", modelId });
        toast("model set");
      }
    });
  });
}

async function loadChildThinking(/** @type {any} */ id) {
  const el = /** @type {HTMLSelectElement} */ (requiredElement("cc-thinking"));
  if (!el) return;
  const levels = ["off", "minimal", "low", "medium", "high"];
  el.innerHTML = controlRow(
    "Set thinking",
    `<select id="cc-thinkSel">${levels.map((l) => `<option>${esc(l)}</option>`).join("")}</select>`,
  );
  requiredElement("cc-thinkSel").addEventListener("change", (e) => {
    postOp({
      op: "child_set_thinking",
      id,
      level: /** @type {HTMLSelectElement} */ (e.target).value,
    }).then((r) => {
      if (!r.ok) toast(r.error);
      else
        appendEntry({
          type: "thinking_level_change",
          thinkingLevel: /** @type {HTMLSelectElement} */ (e.target).value,
        });
    });
  });
}

function childAction(/** @type {any} */ id, /** @type {any} */ name) {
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
        state.seenIds = new Set();
        state.childSince = null;
        state.childIdlePolls = 0;
        state.childSinceGuard = false;
        noteChildSessionAction(id);
        toast("new session");
      }
    });
    return;
  }
  if (name === "clone")
    return postOp({ op: "child_clone", id }).then((r) => {
      if (r.ok) noteChildSessionAction(id);
      else toast(r.error);
      return true;
    });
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

async function loadChildSlash(/** @type {any} */ id) {
  const res = await postOp({ op: "child_get_commands", id });
  if (!res.ok || !isChildOpen(id)) return;
  renderSlash(res.commands || [], "child", id);
}

// ── extension-request prompt (web-UI child) ────────────────────────────────
async function pollChildExt(/** @type {any} */ id) {
  const res = await postOp({ op: "child_ext_pending", id });
  if (!isChildOpen(id) || !res.ok) return;
  const reqs = res.requests || [];
  const host = requiredElement("extPrompt");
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
  if (host && key === state.extRenderedKey) return;
  if (!host) {
    const d = document.createElement("div");
    d.id = "extPrompt";
    d.className = "ext-prompt";
    // Spared from the 300-entry trim (same marker as the trim note).
    d.setAttribute("data-trim-note", "1");
    entriesEl.appendChild(d);
  }
  const h = requiredElement("extPrompt");
  const options = Array.isArray(r.options) ? r.options : [];
  h.innerHTML =
    `<div class="ext-title">${esc(r.title || r.method || "extension request")}</div>` +
    `<div class="ext-options">` +
    options
      .map(
        (/** @type {any} */ o) =>
          `<button data-extopt="${esc(String(o))}">${esc(String(o))}</button>`,
      )
      .join("") +
    `<input id="extFree" placeholder="or type a value…" />` +
    `<button id="extOk">respond</button><button id="extCancel" class="muted">dismiss</button></div>`;
  const respond = (/** @type {any} */ value) =>
    postOp({ op: "child_ext_response", id, reqId: r.id, response: { value } });
  h.querySelectorAll("[data-extopt]").forEach((b) =>
    b.addEventListener("click", () =>
      respond(/** @type {HTMLElement} */ (b).dataset.extopt).then((x) =>
        x.ok ? h.remove() : toast(x.error),
      ),
    ),
  );
  const okBtn = /** @type {HTMLButtonElement} */ (requiredElement("extOk"));
  if (okBtn)
    okBtn.addEventListener("click", () => {
      const free = /** @type {HTMLInputElement} */ (requiredElement("extFree"));
      respond(free ? free.value : undefined).then((x) =>
        x.ok ? h.remove() : toast(x.error),
      );
    });
  const cancel = /** @type {HTMLButtonElement} */ (
    requiredElement("extCancel")
  );
  if (cancel) cancel.addEventListener("click", () => h.remove());
  state.extRenderedKey = key;
  scrollIfNearBottom(true);
}

// ── slash drop-down (collapsed: button → search + grouped list) ────────────
// `control` entries are drivable from the web UI (handleSlash); `terminal`
// entries are display-only (dimmed, not clickable — they run in the
// member's terminal). Arrow keys + Enter select; Esc / outside click closes.

function renderSlash(
  /** @type {any} */ commands,
  /** @type {any} */ target,
  /** @type {any} */ childId = undefined,
) {
  state.slashCommands = commands || [];
  state.slashTarget = target;
  state.slashChildId = childId;
  if (!state.slashCommands.length) {
    slashWrap.classList.add("hidden");
    return;
  }
  slashWrap.classList.remove("hidden");
  closeSlashPanel();
}

function renderSlashList() {
  const q = slashSearch.value.trim().toLowerCase();
  const filtered = state.slashCommands.filter(
    (c) =>
      !q ||
      c.name.toLowerCase().includes(q) ||
      (c.description || "").toLowerCase().includes(q),
  );
  const items = [
    ...filtered
      .filter((c) => c.drivable !== "terminal")
      .map((c) => ({ c, kind: "control" })),
    ...filtered
      .filter((c) => c.drivable === "terminal")
      .map((c) => ({ c, kind: "terminal" })),
  ];
  state.slashIndex = items.length ? 0 : -1;
  slashList.innerHTML = items.length
    ? items
        .map(
          ({ c, kind }, i) =>
            `<div class="slash-item${kind === "terminal" ? " terminal" : ""}${i === state.slashIndex ? " active" : ""}" data-i="${i}">` +
            `<span class="slash-name">/${esc(c.name)}</span>` +
            `<span class="slash-desc muted">${esc(c.description || (kind === "terminal" ? "use the terminal" : ""))}</span>` +
            `</div>`,
        )
        .join("")
    : '<div class="muted small slash-pad">no matching commands</div>';
  // Stow the filtered list for keyboard selection.
  state.slashItems = items;
  slashList.querySelectorAll(".slash-item").forEach((el) => {
    const i = Number(/** @type {HTMLElement} */ (el).dataset.i);
    el.addEventListener("click", () => chooseSlash(i));
    el.addEventListener("mousemove", () => setSlashIndex(i));
  });
}

function setSlashIndex(/** @type {any} */ i) {
  const items = state.slashItems;
  if (!items.length || i < 0 || i >= items.length) return;
  state.slashIndex = i;
  slashList
    .querySelectorAll(".slash-item")
    .forEach((el) =>
      el.classList.toggle(
        "active",
        Number(/** @type {HTMLElement} */ (el).dataset.i) === i,
      ),
    );
  const active = slashList.querySelector(".slash-item.active");
  if (active) active.scrollIntoView({ block: "nearest" });
}

function chooseSlash(/** @type {any} */ i) {
  const items = state.slashItems;
  const it = items[i];
  if (!it) return;
  if (it.kind === "terminal") {
    toast(`/${it.c.name} is terminal-only — run it in that member's terminal`);
    return;
  }
  closeSlashPanel();
  handleSlash(it.c.name, state.slashTarget, state.slashChildId);
}

function openSlashPanel() {
  if (!state.slashCommands.length) return;
  slashPanel.classList.remove("hidden");
  slashSearch.value = "";
  renderSlashList();
  slashSearch.focus();
}

function closeSlashPanel() {
  slashPanel.classList.add("hidden");
}

slashBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (slashPanel.classList.contains("hidden")) openSlashPanel();
  else closeSlashPanel();
});
slashSearch.addEventListener("input", renderSlashList);
slashSearch.addEventListener("keydown", (e) => {
  const items = state.slashItems;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    setSlashIndex(Math.min(state.slashIndex + 1, items.length - 1));
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    setSlashIndex(Math.max(state.slashIndex - 1, 0));
  } else if (e.key === "Enter") {
    e.preventDefault();
    chooseSlash(state.slashIndex);
  } else if (e.key === "Escape") {
    e.stopPropagation();
    closeSlashPanel();
  }
});
document.addEventListener("click", (e) => {
  if (
    !slashPanel.classList.contains("hidden") &&
    !(/** @type {Element} */ (e.target).closest("#slashWrap"))
  )
    closeSlashPanel();
});

function handleSlash(
  /** @type {any} */ name,
  /** @type {any} */ target,
  /** @type {any} */ childId,
) {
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
  if (!state.openPane) return;
  const text = composerInput.value;
  if (!text.trim()) return;
  const childId = state.openPane.kind === "child" ? state.openPane.id : null;
  composerError.textContent = "";
  sendBtn.disabled = true;
  let p;
  if (state.openPane.kind === "member") {
    if (text.trimStart().startsWith("/")) {
      composerError.textContent = ATTACHED_NOTICE;
      sendBtn.disabled = false;
      return;
    }
    p = postOp({ op: "send", pid: state.openPane.pid, text });
  } else {
    // Hoisted: the select is read once per submit, so the mode and the op
    // it selects can never disagree (a change between two reads would
    // have split the branch).
    const mode = composerModeSelect.value;
    const op =
      mode === "steer"
        ? "child_steer"
        : mode === "followUp"
          ? "child_follow_up"
          : "child_prompt";
    p = postOp({ op, id: state.openPane.id, message: text });
  }
  p.then((res) => {
    if (res.ok) {
      composerInput.value = "";
      if (childId !== null) noteChildWorkflowPrompt(childId, text);
    } else composerError.textContent = res.error || "send failed";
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
const spawnDialog = requiredElement("spawnDialog");
const spawnDir = /** @type {HTMLSelectElement} */ (requiredElement("spawnDir"));
const spawnDirCustom = /** @type {HTMLInputElement} */ (
  requiredElement("spawnDirCustom")
);
const spawnModel = /** @type {HTMLSelectElement} */ (
  requiredElement("spawnModel")
);
const spawnThinking = /** @type {HTMLSelectElement} */ (
  requiredElement("spawnThinking")
);
const spawnPrompt = /** @type {HTMLTextAreaElement} */ (
  requiredElement("spawnPrompt")
);
const spawnResume = requiredElement("spawnResume");
const resumeSession = /** @type {HTMLSelectElement} */ (
  requiredElement("resumeSession")
);
const spawnError = requiredElement("spawnError");
const spawnBtn = /** @type {HTMLButtonElement} */ (requiredElement("spawnBtn"));

requiredElement("newSessionBtn").addEventListener("click", openSpawnDialog);
requiredElement("spawnCancel").addEventListener("click", closeSpawnDialog);
spawnDialog.addEventListener("click", (e) => {
  if (e.target === spawnDialog) closeSpawnDialog();
});
spawnBtn.addEventListener("click", doSpawn);

async function openSpawnDialog() {
  spawnError.textContent = "";
  spawnPrompt.value = "";
  spawnThinking.value = "";
  spawnDirCustom.value = "";
  const dirs = await postOp({ op: "dirs" });
  state.allowedDirs = dirs.ok ? dirs.dirs || [] : [];
  // Allowlist entries are PREFIXES: the label says so (anything under the
  // entry is spawnable), and the free-text input below accepts ANY subdir
  // (created at spawn if missing — see rpc-children.ts startChild).
  spawnDir.innerHTML = state.allowedDirs.length
    ? `<option value="">—</option>` +
      state.allowedDirs
        .map(
          (d) =>
            `<option value="${esc(d)}">${esc(d)} (and everything under it)</option>`,
        )
        .join("")
    : '<option value="">(none allowed)</option>';
  const models = await postOp({ op: "owner_models" });
  if (models.ok) {
    spawnModel.innerHTML =
      '<option value="">default</option>' +
      (models.models || [])
        .map(
          (/** @type {any} */ m) =>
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

/** The effective spawn dir: the typed path wins over the select. */
function effectiveSpawnDir() {
  return spawnDirCustom.value.trim() || spawnDir.value;
}

// The two controls are mutually exclusive: typing deselects the select;
// picking a select entry clears the typed path. Both re-load the resume
// picker for the effective cwd (debounced — see loadResumeSessionsSoon).
spawnDir.addEventListener("change", () => {
  spawnDirCustom.value = "";
  loadResumeSessionsSoon();
});
spawnDirCustom.addEventListener("input", () => {
  if (spawnDirCustom.value.trim()) spawnDir.value = "";
  loadResumeSessionsSoon();
});

// Keystroke debounce + out-of-order guard for the resume picker: the
// free-text dir input fires per keystroke, and each fire POSTs `sessions`
// for the current prefix. A STALE response for a shorter prefix must not
// clobber the newer list, so (a) a ~150 ms debounce coalesces the
// keystroke burst (imperceptible; the select `change` rides the same path
// for one code path) and (b) a sequence counter (state.resumeSeq) drops
// any response that a newer request superseded. openSpawnDialog calls
// loadResumeSessions() directly (fresh dialog — load immediately, and the
// seq bump also cancels any pending debounced load from a prior session).
const RESUME_DEBOUNCE_MS = 150;
function loadResumeSessionsSoon() {
  state.resumeSeq++; // supersede any in-flight response
  if (state.resumeTimer) clearTimeout(state.resumeTimer);
  state.resumeTimer = setTimeout(() => {
    state.resumeTimer = null;
    void loadResumeSessions();
  }, RESUME_DEBOUNCE_MS);
}
async function loadResumeSessions() {
  const seq = ++state.resumeSeq;
  const cwd = effectiveSpawnDir();
  resumeSession.innerHTML = '<option value="">—</option>';
  if (!cwd) {
    spawnResume.classList.add("hidden");
    return;
  }
  const res = await postOp({ op: "sessions", cwd });
  // Out-of-order guard: a newer request fired while this one was in
  // flight — its response owns the picker, not this stale one.
  if (seq !== state.resumeSeq) return;
  const sessions = res.ok ? res.sessions || [] : [];
  if (!sessions.length) {
    spawnResume.classList.add("hidden");
    return;
  }
  resumeSession.innerHTML =
    '<option value="">—</option>' +
    sessions
      .map(
        (/** @type {any} */ s) =>
          `<option value="${esc(s.path)}">${esc(s.name || s.path)}</option>`,
      )
      .join("");
  spawnResume.classList.remove("hidden");
}

async function doSpawn() {
  const cwd = effectiveSpawnDir();
  if (!cwd) {
    spawnError.textContent = "choose or type a directory";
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
  const c = state.lastChildren.find((x) => Number(x.id) === Number(id)) || {
    id,
    pid: res.pid,
    cwd,
    sessionFile: res.sessionFile,
    status: "starting",
  };
  setTimeout(() => {
    refreshChildren().then(() => {
      const fresh = state.lastChildren.find((x) => Number(x.id) === Number(id));
      // Dead-child spawn guard (same rule as the row-click path): the
      // child can die inside this ~400 ms refresh window. A pane for it
      // would only show a frozen transcript; its diagnostics (exit code +
      // stderr tail) live in the table row, so surface the row's dead
      // hint instead of opening the pane.
      if (fresh && fresh.status === "dead") {
        const detail = fresh.exitSignal
          ? ` (${fresh.exitSignal})`
          : fresh.exitCode !== null && fresh.exitCode !== undefined
            ? ` (code ${fresh.exitCode})`
            : "";
        toast(`child ${id} is dead${detail} — see its table row`);
        return;
      }
      if (fresh || c) openChild(fresh || c);
    });
  }, 400);
}

// ── children poll ──────────────────────────────────────────────────────────
function refreshChildren() {
  const requestSeq = ++state.childrenPollSeq;
  const promise = postOp({ op: "children" })
    .then((res) => {
      if (requestSeq !== state.childrenPollSeq) return state.childrenPollLatest;
      if (res.ok)
        renderChildren(Array.isArray(res.children) ? res.children : []);
      if (res.ok && Array.isArray(res.allowedDirs)) {
        state.allowedDirs = res.allowedDirs;
        // Workflows topbar: keep the dir picker options in sync with the
        // allowlist (a /web-ui-dirs add should appear without a reload).
        // Only a CHANGED allowlist (a real event) or a list that is ≥10 s
        // old is worth a workflow.list from this 2.5 s tick — the render
        // no-ops on an unchanged signature anyway, but the op + the
        // server's dir reads are not free. Manual triggers (dir picker,
        // custom dir, refresh button, post-run debounce) stay immediate.
        const dirsChanged = syncWfDirs();
        if (
          wfDirValue() &&
          (dirsChanged || Date.now() - state.wfListAt >= WF_LIST_AUTOMS)
        ) {
          loadWorkflows();
        }
      }
    })
    .catch(() => {});
  state.childrenPollLatest = promise;
  return promise;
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
  return !!state.sse && state.sse.readyState === EventSource.OPEN;
}
setInterval(() => {
  if (document.hidden && sseConnected()) return; // SSE delivering — skip
  void refreshChildren();
}, 2500);

// ── delegated pipeline/workflow transcripts ───────────────────────────────
/** A compact, safe-text rendering of one JSONL session entry. The sidecar is
 *  bounded server-side; keeping the browser renderer independent also lets a
 *  transcript overlay coexist with the normal member/child overlay. */
function delegationTranscriptEntryText(/** @type {any} */ entry) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.type === "message" && entry.message) {
    const msg = entry.message;
    const role = msg.role || "message";
    const parts = [`${role}:`];
    const text = contentText(msg.content);
    if (text) parts.push(text);
    const think = thinkingText(msg.content);
    if (think) parts.push(`thinking:\n${think}`);
    for (const tool of toolCallLines(msg.content)) parts.push(tool);
    return parts.join("\n");
  }
  if (entry.type === "custom") {
    const data = entry.data;
    const phase =
      data && typeof data === "object" && typeof data.phase === "string"
        ? ` ${data.phase}`
        : "";
    return `[${entry.customType || "custom"}]${phase}`;
  }
  if (entry.type === "compaction") return "— context compacted —";
  if (entry.type === "model_change")
    return `model: ${entry.model || entry.modelId || "changed"}`;
  if (entry.type === "thinking_level_change")
    return `thinking: ${entry.thinkingLevel ?? "changed"}`;
  return JSON.stringify(entry);
}

function delegationTranscriptPaths(/** @type {any} */ value) {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return [
    ...new Set(
      values.filter((path) => typeof path === "string" && path.length > 0),
    ),
  ];
}

function closeDelegationTranscript() {
  state.delegationTranscriptSeq += 1;
  if (state.delegationTranscriptTimer) {
    clearInterval(state.delegationTranscriptTimer);
    state.delegationTranscriptTimer = null;
  }
  state.delegationTranscriptPaths = [];
  state.delegationTranscriptNode = null;
  delegationTranscriptOverlay.classList.add("hidden");
  delegationTranscriptEntries.innerHTML = "";
  delegationTranscriptNotice.classList.add("hidden");
}

/** Open (or replace) the independent delegated-transcript overlay. */
function openDelegationTranscript(
  /** @type {any} */ paths,
  /** @type {any} */ title,
  node = /** @type {any} */ (null),
) {
  const clean = delegationTranscriptPaths(paths);
  state.delegationTranscriptSeq += 1;
  if (state.delegationTranscriptTimer) {
    clearInterval(state.delegationTranscriptTimer);
    state.delegationTranscriptTimer = null;
  }
  state.delegationTranscriptPaths = clean;
  state.delegationTranscriptNode = node;
  state.delegationTranscriptTitleText = title || "subagent transcript";
  delegationTranscriptTitle.textContent = state.delegationTranscriptTitleText;
  delegationTranscriptEntries.innerHTML = "";
  delegationTranscriptNotice.classList.remove("hidden");
  delegationTranscriptNotice.textContent = clean.length
    ? "loading transcript…"
    : "no transcript sidecar was recorded for this subagent";
  delegationTranscriptOverlay.classList.remove("hidden");
  if (!clean.length) return;
  void pollDelegationTranscript();
  state.delegationTranscriptTimer = setInterval(() => {
    void pollDelegationTranscript();
  }, 1000);
}

/** Keep an already-open node transcript in sync with retry/map paths as the
 *  workflow marker is polled. Ledger-entry overlays pass no node and stay
 *  frozen to the paths in that durable entry. */
function updateDelegationTranscriptNode(
  /** @type {any} */ childId,
  /** @type {any} */ nodeId,
  /** @type {any} */ paths,
) {
  const target = state.delegationTranscriptNode;
  if (!target || target.childId !== childId || target.nodeId !== nodeId) return;
  const clean = delegationTranscriptPaths(paths);
  if (JSON.stringify(clean) === JSON.stringify(state.delegationTranscriptPaths))
    return;
  state.delegationTranscriptPaths = clean;
  state.delegationTranscriptSeq += 1;
  if (!delegationTranscriptOverlay.classList.contains("hidden")) {
    delegationTranscriptNotice.classList.remove("hidden");
    if (!clean.length) {
      delegationTranscriptEntries.innerHTML = "";
      delegationTranscriptNotice.textContent =
        "no transcript sidecar was recorded for this subagent";
    } else {
      delegationTranscriptNotice.textContent = "loading transcript…";
      void pollDelegationTranscript();
    }
  }
}

async function pollDelegationTranscript() {
  const seq = state.delegationTranscriptSeq;
  const paths = [...state.delegationTranscriptPaths];
  if (!seq || !paths.length) return;
  const responses = await Promise.all(
    paths.map((path) =>
      postOp({ op: "delegation.transcript", path }).catch((error) => ({
        ok: false,
        error: String(error?.message || error),
      })),
    ),
  );
  if (
    seq !== state.delegationTranscriptSeq ||
    delegationTranscriptOverlay.classList.contains("hidden")
  )
    return;
  const groups = /** @type {HTMLElement[]} */ ([]);
  let anyTruncated = false;
  let anyError = false;
  responses.forEach((res, index) => {
    const group = document.createElement("section");
    group.className = "delegation-transcript-group";
    const heading = document.createElement("h3");
    heading.textContent =
      paths.length === 1
        ? "subagent transcript"
        : `subagent transcript ${index + 1}/${paths.length}`;
    const pre = document.createElement("pre");
    if (!res.ok) {
      anyError = true;
      pre.textContent = res.error || "transcript unavailable";
    } else {
      const history = Array.isArray(res.history) ? res.history : [];
      anyTruncated ||= res.truncated === true;
      if (!history.length) {
        pre.textContent = "transcript has not been written yet";
      } else {
        pre.textContent =
          history
            .map(delegationTranscriptEntryText)
            .filter(Boolean)
            .join("\n\n") || "…";
      }
    }
    group.append(heading, pre);
    groups.push(group);
  });
  delegationTranscriptEntries.innerHTML = "";
  for (const group of groups) delegationTranscriptEntries.appendChild(group);
  delegationTranscriptNotice.classList.remove("hidden");
  delegationTranscriptNotice.textContent = anyError
    ? "some transcript sidecars are unavailable; retrying…"
    : anyTruncated
      ? "showing the bounded tail of a large transcript"
      : "live transcript — updates while the subagent runs";
}

/** Render the durable pipeline/workflow ledger pointer as a clickable row. */
function renderDelegationLedgerEntry(
  /** @type {any} */ el,
  /** @type {any} */ entry,
) {
  const data = entry.data;
  if (!data || typeof data !== "object") return;
  const paths = delegationTranscriptPaths(
    data.transcriptPaths ?? data.transcriptPath,
  );
  if (!paths.length) return;
  el.className = "entry system delegation-entry";
  const label = document.createElement("span");
  const command = typeof data.command === "string" ? data.command : "pipeline";
  const phase = typeof data.phase === "string" ? data.phase : "subagent";
  const status = typeof data.status === "string" ? data.status : "finished";
  label.textContent = `⚙ ${command}: ${phase} ${status}`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "transcript-link";
  button.textContent =
    paths.length > 1 ? `transcripts (${paths.length})` : "transcript";
  button.title = "open this subagent's transcript";
  button.addEventListener("click", () =>
    openDelegationTranscript(paths, `${command} · ${phase} transcript`),
  );
  el.append(label, button);
}

// ── entry rendering ────────────────────────────────────────────────────────
function contentText(/** @type {any} */ content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}
function toolCallLines(/** @type {any} */ content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === "toolCall")
    .map((b) => {
      let args;
      try {
        args = JSON.stringify(b.arguments ?? {});
        if (args.length > 80) args = args.slice(0, 77) + "…";
      } catch {
        args = "{}";
      }
      return `⚙ ${b.name || "tool"} ${args}`;
    });
}
function thinkingText(/** @type {any} */ content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "thinking" && typeof b.thinking === "string")
    .map((b) => b.thinking)
    .join("\n");
}

function appendEntry(
  /** @type {any} */ entry,
  opts = /** @type {{fromHistory?: boolean}} */ ({}),
) {
  // Returns true when a new <div> was appended to the transcript (used by
  // the child poll loop to detect idle polls); false on dedupe/no-op.
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.id === "string") {
    if (state.seenIds.has(entry.id)) return false;
    state.seenIds.add(entry.id);
  }
  const el = document.createElement("div");
  // The id rides on the element so the DOM trim below can keep
  // state.seenIds bounded: a long-lived pane otherwise accumulates every
  // entry id ever shown (the Set is never trimmed anywhere else).
  if (typeof entry.id === "string") el.setAttribute("data-entry-id", entry.id);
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
  } else if (
    entry.type === "custom" &&
    (entry.customType === "pipeline:run-state" ||
      entry.customType === "workflow:run-state")
  ) {
    renderDelegationLedgerEntry(el, entry);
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
      const victimId = victim.getAttribute("data-entry-id");
      if (victimId) state.seenIds.delete(victimId);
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

function scrollIfNearBottom(
  /** @type {any} */ force,
  /** @type {any} */ beforeDelta = undefined,
) {
  const nearBottom =
    beforeDelta === null || beforeDelta === undefined ? true : beforeDelta < 80;
  if (force || nearBottom) entriesEl.scrollTop = entriesEl.scrollHeight;
}

function renderMessage(/** @type {any} */ el, /** @type {any} */ msg) {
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
      const pre = d.querySelector("pre");
      if (pre) {
        pre.textContent = text.length > 2000 ? text.slice(0, 1997) + "…" : text;
      }
      el.appendChild(d);
    }
  } else {
    el.className = "entry system";
    el.textContent = contentText(msg && msg.content) || role || "";
  }
}

// ── password prompt (page-level, above everything) ─────────────────────────
function showAuthPrompt(/** @type {any} */ message) {
  if (state.authPromptOpen) return; // one prompt at a time (re-entrant 401s)
  state.authPromptOpen = true;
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
  const fail = (/** @type {any} */ msg) => {
    errEl.textContent = msg;
  };
  const submit = async () => {
    const pw = input.value;
    if (!pw) {
      fail("enter a password");
      return;
    }
    btn.disabled = true;
    errEl.textContent = "";
    // ONE-SHOT auth handshake: the password rides this single request as
    // the X-Web-UI-Password header and is then FORGOTTEN (input cleared,
    // pendingAuthPw never even persists past this call). On success the
    // server has already set its HttpOnly session cookie on this response,
    // so location.reload() re-opens everything on the cookie alone — the
    // raw password never re-enters a request and never touches storage.
    // Minting a stream_ticket is the probe: it is auth-gated like every
    // other op, and the throwaway ticket costs nothing. The password is
    // the local `pw` and nothing more — no module-level copy exists.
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
      state.serverPasswordSet = true;
      updateTrustBanner();
      location.reload(); // clean re-sync: SSE + all state re-fetch on the cookie
      btn.disabled = false;
      return;
    }
    btn.disabled = false;
    if (status === 401) fail("wrong password");
    else fail(status ? `HTTP ${status}` : "server unreachable");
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
function toast(/** @type {any} */ msg) {
  let t = requiredElement("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.className = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.remove("hidden");
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => t.classList.add("hidden"), 3500);
}

// ── SSE ────────────────────────────────────────────────────────────────────
function markConnected() {
  connBadge.textContent = "live";
  connBadge.classList.add("ok");
}

// One-shot ticket mint backoff (non-401 failures only — see openSse):
// base 2500 ms, ×2 per consecutive failure, capped at 30 s. A pending
// timer is superseded by any newer openSse() call (the gen counter makes
// stale callbacks no-ops), so at most one retry is in flight.
const SSE_TICKET_RETRY_BASE = 2500;
const SSE_TICKET_RETRY_MAX = 30000;
function scheduleSseTicketRetry() {
  const delay = state.sseRetryDelay || SSE_TICKET_RETRY_BASE;
  state.sseRetryDelay = Math.min(delay * 2, SSE_TICKET_RETRY_MAX);
  if (state.sseRetryTimer) clearTimeout(state.sseRetryTimer);
  state.sseRetryTimer = setTimeout(() => {
    state.sseRetryTimer = null;
    void openSse();
  }, delay);
}

// Client-managed EventSource: the server issues one-shot short-lived tickets
// (a NEW ticket is required for EVERY EventSource connection, including
// reconnects), so EventSource's built-in auto-retry (which would reuse the
// same, already-consumed ticket URL) must NOT be relied upon. openSse()
// mints a fresh ticket via postOp (authenticated by the browser's HttpOnly
// session cookie — see the auth section — and routing 401 → showAuthPrompt),
// creates the EventSource, and stores it in the module-level `state.sse`. The generation
// counter (state.sseGen) ensures a stale EventSource's handlers never act after a
// newer connection supersedes it.
function openSse() {
  const gen = ++state.sseGen;
  postOp({ op: "stream_ticket" })
    .then((res) => {
      if (gen !== state.sseGen) return; // superseded by a newer openSse call
      // The mint response carries the server's authoritative trust-model
      // bit (is a password set) — the trust-model banner's only input.
      if (res && typeof res.passwordSet === "boolean") {
        state.serverPasswordSet = res.passwordSet;
        updateTrustBanner();
      }
      const ticket = res && res.ticket;
      if (!res.ok || !ticket) {
        if (res && res.status === 401) {
          // 401 → postOp already surfaced the auth prompt; don't spin —
          // the password submit does location.reload(), which re-opens the
          // SSE. (Recovery is the re-login path, not a retry.)
          return;
        }
        // NON-401 ticket failure (429 ticket cap, 500, …): without a
        // retry here the EventSource stays dead FOREVER (no stream → wall
        // freezes). Schedule a backoff retry — base 2500 ms (the same beat
        // as the server-unreachable path below), doubling per consecutive
        // failure, capped at 30 s; reset to the base on a successful open.
        connBadge.textContent = "reconnecting…";
        connBadge.classList.remove("ok");
        scheduleSseTicketRetry();
        return;
      }
      if (state.sse && state.sse.readyState !== EventSource.CLOSED)
        state.sse.close();
      const es = new EventSource(
        "/events?ticket=" + encodeURIComponent(ticket),
      );
      state.sse = es;
      es.addEventListener("open", () => {
        if (gen !== state.sseGen) return;
        // Connected: any ticket-failure backoff is spent.
        state.sseRetryDelay = 0;
        if (state.sseRetryTimer) {
          clearTimeout(state.sseRetryTimer);
          state.sseRetryTimer = null;
        }
        markConnected();
        void refreshChildren();
        // The failed-over server starts with an EMPTY tail set: re-POST
        // tail for EVERY member the wall follows (idempotent — the server
        // dedupes and the client buffer is only seeded when empty).
        for (const pid of [...state.tailingPids])
          void postTail(pid, { forWall: true });
      });
      es.addEventListener("fleet.update", (e) => {
        if (gen !== state.sseGen) return;
        try {
          state.lastSnapshot = JSON.parse(/** @type {MessageEvent} */ (e).data);
          renderFleet(state.lastSnapshot);
          if (isMemberOpen()) {
            const m = (state.lastSnapshot.members || []).find(
              (/** @type {any} */ x) => x.pid === state.openPane.pid,
            );
            if (m) {
              state.openPane.member = m;
              // Keep the focused parent's subagent sub-list fresh
              // (subagents appear/disappear as their pids come and go).
              if (!m.subagent) renderSubagentList(m);
            }
          }
        } catch {
          /* ignore malformed frames */
        }
        markConnected();
      });
      es.addEventListener("entry", (e) => {
        if (gen !== state.sseGen) return;
        let data;
        try {
          data = JSON.parse(/** @type {MessageEvent} */ (e).data);
        } catch {
          return;
        }
        if (!data || typeof data.pid !== "number") return;
        // Malformed frame (no entry payload): never push into the capped
        // wall buffer.
        if (!data.entry) return;
        // Wall buffer (capped + id-de-duped per member) → drives the mini
        // transcripts.
        pushTailEntry(data.pid, data.entry);
        // Most-recently-active bump (drives the tail-cap ranking in
        // renderFleet).
        state.wallActivity.set(data.pid, ++state.activitySeq);
        if (state.wallCards.has(data.pid)) renderMini(data.pid);
        // Subagent sub-list preview (focused parent pane) refreshes too.
        // (renderSubagentList no-ops via its signature when nothing
        // rendered changed.)
        if (
          isMemberOpen() &&
          !state.openPane.member.subagent &&
          data.pid !== state.openPane.pid &&
          !subagentListEl.classList.contains("hidden")
        ) {
          renderSubagentList(state.openPane.member);
        }
        if (isMemberOpen(data.pid)) {
          waitingNote.classList.add("hidden");
          appendEntry(data.entry, { fromHistory: false });
        }
      });
      es.onerror = (e) => {
        if (gen !== state.sseGen) return; // superseded — do nothing
        if (e && /** @type {MessageEvent} */ (e).data) {
          // Server-sent error frame (not a disconnect)
          try {
            const d = JSON.parse(/** @type {MessageEvent} */ (e).data);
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
      if (gen === state.sseGen) setTimeout(openSse, 2500);
    });
}
void openSse();

// initial children fetch
void refreshChildren();

// Trust-model banner: show on a fresh tab when no password is in use
// (a later 401 or the server's passwordSet answer retires it — see
// updateTrustBanner).
updateTrustBanner();

// ── global keys ──────────────────────────────────────────────────────────
// Esc closes the topmost layer: delegated transcript → spawn dialog →
// slash panel → focus overlay (which itself steps back to the parent screen
// on nested subagent focus).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!delegationTranscriptOverlay.classList.contains("hidden")) {
    closeDelegationTranscript();
    return;
  }
  if (!wfRunDialog.classList.contains("hidden")) {
    closeWfRunDialog();
    return;
  }
  if (!spawnDialog.classList.contains("hidden")) {
    closeSpawnDialog();
    return;
  }
  if (!slashPanel.classList.contains("hidden")) {
    closeSlashPanel();
    return;
  }
  if (!focusOverlay.classList.contains("hidden")) {
    closeDetail();
  }
});

// ── Workflows (user-defined agent pipelines — docs/workflows.md) ─────────
// Topbar section: dir picker (fed from the spawn allowlist) → workflow.list
// rows; Edit opens the editor page in a new tab, Run opens the confirmation
// dialog (dir + name + JSON args) → workflow.run spawns a web-UI child whose
// initial prompt runs the workflow. For a workflow child the child pane
// carries a live run-status strip: workflow.status ~1/s → node rows with
// status icons (the runner writes per-node statuses into state.json).
// Everything is best-effort per tick: a transient 400 (child busy, no run
// yet) just renders the current knowledge and retries next second.

/** The currently-selected workflow dir: the custom input wins (it is what
 *  the user is typing); otherwise the allowlist select. */
function wfDirValue() {
  const custom = wfDirCustom.value.trim();
  if (custom) return custom;
  return wfDirSel.value;
}

function wfEditorUrl(
  /** @type {any} */ dir,
  /** @type {any} */ name = undefined,
) {
  const p = new URLSearchParams({ dir });
  if (name) p.set("name", name);
  return `/workflow.html?${p.toString()}`;
}

function wfDocKey(/** @type {any} */ cwd, /** @type {any} */ name) {
  return JSON.stringify([cwd, name]);
}

/** Invalidate both resolved docs and their in-flight fetches. The epoch
 *  captured by wfDocFor prevents an old request from writing into the new
 *  generation after a save, trust change, or session replacement. */
function invalidateWfDocs() {
  state.wfDocEpoch += 1;
  state.wfDocs.clear();
  state.wfDocPending.clear();
}

function observeWfDocVersion(
  /** @type {any} */ version,
  /** @type {any} */ cwd,
  name = /** @type {string|null} */ (null),
  sourcePendingKey = /** @type {string|null} */ (null),
) {
  if (version === undefined || !cwd) return;
  const key = wfDocKey(cwd, name);
  if (version === null) {
    const hadCachedState =
      state.wfDocVersions.has(key) ||
      state.wfDocs.size > 0 ||
      state.wfDocPending.size > 0;
    state.wfDocVersions.delete(key);
    if (hadCachedState) invalidateWfDocs();
    return;
  }
  const previous = state.wfDocVersions.get(key);
  if (previous === version) return;
  state.wfDocVersions.set(key, version);
  // A version observed outside this request also supersedes any older
  // in-flight get. Exclude the request which is currently publishing its
  // own first version, otherwise that request would invalidate itself.
  const otherPending = [...state.wfDocPending.keys()].some(
    (pendingKey) => pendingKey !== sourcePendingKey,
  );
  if (previous !== undefined || state.wfDocs.size > 0 || otherPending)
    invalidateWfDocs();
}

/** Render the workflow rows (no-op on an unchanged signature — the 2.5 s
 *  children poll re-lists every tick). */
function renderWfList(/** @type {any} */ workflows, /** @type {any} */ cwd) {
  const sig =
    workflows
      .map((/** @type {any} */ w) => w.name + "|" + w.scope)
      .join("\u0000") +
    "|" +
    cwd;
  if (sig === state.wfListSig && wfListBody.children.length) return;
  state.wfListSig = sig;
  if (!workflows.length) {
    wfListBody.innerHTML =
      '<tr><td colspan="3" class="muted">no workflows here — + New workflow to create one</td></tr>';
    return;
  }
  wfListBody.innerHTML = workflows
    .map(
      (/** @type {any} */ w) => `<tr data-wf="${esc(w.name)}">
        <td>${esc(w.name)}</td>
        <td class="muted">${esc(w.scope)}</td>
        <td>
          <button type="button" data-wfa="edit" data-wf="${esc(w.name)}">Edit</button>
          <button type="button" data-wfa="run" data-wf="${esc(w.name)}">Run</button>
        </td>
      </tr>`,
    )
    .join("");
}

/**
 * workflow.list for the selected dir (or the "select a directory" row).
 * Stamps state.wfListAt FIRST (before the async postOp) so a burst of
 * triggers (tick + manual) can't double-fire inside the auto window.
 */
function loadWorkflows() {
  state.wfListAt = Date.now();
  const cwd = wfDirValue();
  if (!cwd) {
    state.wfListRequestSeq += 1;
    state.wfListSig = "";
    wfListBody.innerHTML =
      '<tr><td colspan="3" class="muted">select a directory to list workflows</td></tr>';
    return Promise.resolve();
  }
  if (state.wfListInFlight && state.wfListInFlightCwd === cwd)
    return state.wfListInFlight;
  const requestSeq = ++state.wfListRequestSeq;
  const promise = postOp({ op: "workflow.list", cwd })
    .then((res) => {
      if (requestSeq !== state.wfListRequestSeq) return;
      if (res.ok) {
        if (res.workflowVersion === undefined) invalidateWfDocs();
        else observeWfDocVersion(res.workflowVersion, cwd);
        // Do not let a slow response for the previously selected directory
        // overwrite the rows for the directory currently in the picker.
        if (wfDirValue() === cwd) renderWfList(res.workflows || [], cwd);
      } else {
        invalidateWfDocs();
      }
      // a 400 (dir off the allowlist) is surfaced once on manual refresh:
    })
    .catch(() => {})
    .finally(() => {
      if (state.wfListInFlight === promise) {
        state.wfListInFlight = null;
        state.wfListInFlightCwd = null;
      }
    });
  state.wfListInFlight = promise;
  state.wfListInFlightCwd = cwd;
  return promise;
}

/** Keep the dir <select> options in sync with state.allowedDirs.
 *  Returns true when the allowlist signature CHANGED — the change-decision
 *  lives here (same `dirs.join("\u0000")` signature as before) so callers
 *  can act on a real event (immediate re-list) instead of duplicating the
 *  compare in two places. */
function syncWfDirs() {
  const dirs = state.allowedDirs;
  const sig = dirs.join("\u0000");
  if (sig === state.wfDirSig) return false;
  state.wfDirSig = sig;
  const cur = wfDirSel.value;
  wfDirSel.innerHTML =
    '<option value="">—</option>' +
    dirs
      .map((d) => `<option value="${esc(d)}">${esc(shortCwd(d))}</option>`)
      .join("");
  if (cur && dirs.includes(cur)) wfDirSel.value = cur;
  return true;
}

// Run confirmation dialog ─────────────────────────────────────────────────
let wfRunCtx = /** @type {{cwd: string, name: string}|null} */ (null);

function updateWfRunDialogButtons() {
  const ok = /** @type {HTMLButtonElement} */ (requiredElement("wfRunOkBtn"));
  if (ok) ok.disabled = Boolean(state.wfRunPending || state.wfRunOpenError);
}

function openWfRunDialog(/** @type {any} */ cwd, /** @type {any} */ name) {
  const dialogSeq = ++state.wfRunDialogSeq;
  // Opening another dialog invalidates only the dialog's get completion.
  // A workflow.run already in flight remains pending across close/reopen,
  // so a retry cannot spawn a duplicate child while the first is unresolved.
  state.wfRunOpenError = false;
  wfRunCtx = { cwd, name };
  wfRunName.value = name;
  wfRunDir.value = cwd;
  wfRunArgs.value = "";
  wfRunArgs.placeholder = "{}";
  if (wfRunArgsHint) wfRunArgsHint.textContent = "";
  wfRunError.textContent = "";
  updateWfRunDialogButtons();
  wfRunDialog.classList.remove("hidden");
  wfRunArgs.focus();
  postOp({ op: "workflow.get", cwd, name })
    .then((res) => {
      if (
        dialogSeq !== state.wfRunDialogSeq ||
        !wfRunCtx ||
        wfRunCtx.cwd !== cwd ||
        wfRunCtx.name !== name
      )
        return;
      if (res.ok) {
        state.wfRunOpenError = false;
        if (res.workflowVersion === undefined) invalidateWfDocs();
        else observeWfDocVersion(res.workflowVersion, cwd, name);
      } else {
        state.wfRunOpenError = true;
        invalidateWfDocs();
        updateWfRunDialogButtons();
        if (res.error) wfRunError.textContent = res.error;
        return;
      }
      updateWfRunDialogButtons();
      if (!res.workflow) return;
      const args = res.workflow.args || {};
      const names = Object.keys(args);
      if (names.length === 0) return;
      wfRunArgs.placeholder = JSON.stringify(
        Object.fromEntries(names.map((n) => [n, ""])),
      );
      if (wfRunArgsHint) {
        wfRunArgsHint.textContent =
          "declared args — " +
          names
            .map((n) => {
              const d = args[n] || {};
              const parts = [n];
              if (d.required) parts.push("required");
              if (typeof d.default === "string" && d.default !== "")
                parts.push(`default: ${d.default}`);
              if (typeof d.description === "string" && d.description !== "")
                parts.push(`— ${d.description}`);
              return parts.join(" ");
            })
            .join("  ·  ");
      }
    })
    .catch(() => {});
}

function closeWfRunDialog() {
  state.wfRunDialogSeq += 1;
  state.wfRunOpenError = false;
  wfRunDialog.classList.add("hidden");
  wfRunCtx = null;
  updateWfRunDialogButtons();
}

/** Validate the args textarea (JSON object of strings) and dispatch
 *  workflow.run. On success: remember the child as a workflow child
 *  (strip association) and open its pane. */
function doWfRun() {
  if (!wfRunCtx || state.wfRunPending || state.wfRunOpenError) return;
  const { cwd, name } = wfRunCtx;
  const dialogSeq = state.wfRunDialogSeq;
  const requestSeq = ++state.wfRunRequestSeq;
  const raw = wfRunArgs.value.trim();
  let args;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("must be a JSON object");
      args = Object.create(null);
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v !== "string")
          throw new Error(`"${k}" must be a string value`);
        args[k] = v;
      }
    } catch (err) {
      wfRunError.textContent = String(err.message || err);
      return;
    }
  }
  state.wfRunPending = true;
  updateWfRunDialogButtons();
  wfRunError.textContent = "";
  postOp({ op: "workflow.run", cwd, name, args })
    .then((res) => {
      if (requestSeq !== state.wfRunRequestSeq) return;
      const currentDialog =
        dialogSeq === state.wfRunDialogSeq &&
        wfRunCtx &&
        wfRunCtx.cwd === cwd &&
        wfRunCtx.name === name;
      state.wfRunPending = false;
      updateWfRunDialogButtons();
      if (!res.ok) {
        if (currentDialog) wfRunError.textContent = res.error || "run failed";
        return;
      }
      if (res.workflowVersion === undefined) invalidateWfDocs();
      else observeWfDocVersion(res.workflowVersion, cwd, name);
      const childId = Number(res.childId);
      if (!Number.isInteger(childId) || childId <= 0) {
        const message = "run failed: invalid child id";
        if (currentDialog) wfRunError.textContent = message;
        else toast(message);
        return;
      }
      state.wfMarkerReject.delete(childId);
      state.wfRuns.set(childId, {
        name,
        cwd,
        runId: null,
        sessionId: null,
        childPid: res.pid ?? null,
        childCreatedAt: null,
        sessionFile: res.sessionFile ?? null,
        launched: true,
      });
      toast(`workflow ${name} → child ${childId}`);
      if (currentDialog) closeWfRunDialog();
      refreshChildren().then(() => {
        if (!currentDialog) return;
        const c = state.lastChildren.find((x) => Number(x.id) === childId);
        if (c) openChild(c);
      });
    })
    .catch((err) => {
      if (requestSeq !== state.wfRunRequestSeq) return;
      state.wfRunPending = false;
      updateWfRunDialogButtons();
      const message = String(err?.message || err || "run failed");
      if (
        dialogSeq === state.wfRunDialogSeq &&
        wfRunCtx &&
        wfRunCtx.cwd === cwd &&
        wfRunCtx.name === name
      )
        wfRunError.textContent = message;
      else toast(message);
    });
}

// Run-status strip (child pane) ───────────────────────────────────────────
const WF_STATUS_ICON = /** @type {Record<string, string>} */ ({
  running: "⏳",
  ok: "✓",
  skipped: "⤼",
  failed: "✗",
  rejected: "⏸",
});

/** Cached workflow doc (node ids/types) for the strip's row labels.
 *  Successful docs are memoized per cwd/name; nulls are deliberately not
 *  cached so a trust change or a newly-created file can be retried. */
async function wfDocFor(/** @type {any} */ cwd, /** @type {any} */ name) {
  const key = wfDocKey(cwd, name);
  const cached = state.wfDocs.get(key);
  if (cached) return cached;
  const epoch = state.wfDocEpoch;
  const pendingKey = JSON.stringify([epoch, key]);
  const existing = state.wfDocPending.get(pendingKey);
  if (existing) return existing;
  const request = (async () => {
    const res = await postOp({ op: "workflow.get", cwd, name });
    if (epoch !== state.wfDocEpoch) return null;
    if (!res.ok || !res.workflow) {
      // A trust refusal or a malformed/missing document is authoritative:
      // do not leave an older generation's document available to the strip.
      invalidateWfDocs();
      return null;
    }
    if (res.workflowVersion === null) {
      invalidateWfDocs();
      return null;
    }
    if (res.workflowVersion !== undefined) {
      observeWfDocVersion(res.workflowVersion, cwd, name, pendingKey);
    }
    // A save/trust/version update may have invalidated the cache while this
    // request was in flight; never write the older response into the new
    // generation.
    if (epoch !== state.wfDocEpoch) return null;
    state.wfDocs.set(key, res.workflow);
    // Older owners do not expose a filesystem revision. Keep the legacy
    // memoization behavior for those responses; authoritative run/save/list
    // responses without a version invalidate it explicitly.
    state.wfDocVersions.set(key, res.workflowVersion || "unknown");
    return res.workflow;
  })();
  state.wfDocPending.set(pendingKey, request);
  try {
    return await request;
  } finally {
    if (state.wfDocPending.get(pendingKey) === request) {
      state.wfDocPending.delete(pendingKey);
    }
  }
}

function wfChildFor(/** @type {any} */ childId) {
  childId = Number(childId);
  return (
    state.lastChildren.find((c) => Number(c.id) === childId) ||
    (state.openPane?.kind === "child" && Number(state.openPane.id) === childId
      ? state.openPane.child
      : null)
  );
}

function wfMarkerName(/** @type {any} */ run) {
  if (run?.command && !["workflow", "workflow-resume"].includes(run.command))
    return null;
  let raw =
    typeof run?.commandArgs === "string"
      ? run.commandArgs.trim()
      : typeof run?.prompt === "string"
        ? run.prompt.trim()
        : "";
  const workflowCommand = raw.match(/^\/workflow(?:-resume)?(?:\s|$)/);
  if (workflowCommand) raw = raw.slice(workflowCommand[0].length).trim();
  else if (raw.startsWith("/")) return null;
  if (!raw || raw.startsWith("{")) return null;
  const name = raw.split(/\s+/, 1)[0];
  return name && !name.startsWith("{") ? name : null;
}

function wfNullish(/** @type {any} */ value) {
  return value === null || value === undefined;
}

function wfRejectAssociation(
  /** @type {any} */ childId,
  /** @type {any} */ known,
  rejectEmpty = true,
) {
  if (!known || (!rejectEmpty && !known.runId && !known.sessionId)) {
    state.wfMarkerReject.delete(childId);
    return;
  }
  state.wfMarkerReject.set(
    childId,
    `${known.runId ?? ""}\0${known.sessionId ?? ""}`,
  );
}

/** True only for a positive replacement signal, not for metadata which was
 *  previously unknown and has now arrived. */
function wfChildReplacement(
  /** @type {any} */ known,
  /** @type {any} */ child,
  run = /** @type {any} */ (null),
) {
  if (!known || !child) return false;
  if (
    !wfNullish(known.childPid) &&
    !wfNullish(child.pid) &&
    known.childPid !== child.pid
  )
    return true;
  if (
    !wfNullish(known.childCreatedAt) &&
    !wfNullish(child.createdAt) &&
    known.childCreatedAt !== child.createdAt
  )
    return true;
  if (
    !wfNullish(known.sessionRevision) &&
    Object.prototype.hasOwnProperty.call(child, "sessionRevision") &&
    known.sessionRevision !== child.sessionRevision
  )
    return true;
  if (
    known.sessionFile &&
    Object.prototype.hasOwnProperty.call(child, "sessionFile") &&
    child.status !== "starting" &&
    known.sessionFile !== child.sessionFile
  )
    return true;
  if (run?.sessionId === null && known.sessionId) return true;
  if (run?.sessionId && known.sessionId && known.sessionId !== run.sessionId)
    return true;
  if (
    known.sessionId &&
    Object.prototype.hasOwnProperty.call(child, "sessionId") &&
    known.sessionId !== child.sessionId &&
    (!wfNullish(child.sessionId) || child.status !== "starting")
  )
    return true;
  return false;
}

function wfIdentityChanged(
  /** @type {any} */ known,
  /** @type {any} */ child,
  run = /** @type {any} */ (null),
) {
  if (!known || !child) return false;
  if (wfChildReplacement(known, child, run)) return true;
  if (
    run?.sessionId &&
    known.sessionId !== run.sessionId &&
    (known.sessionId || known.runId || !known.launched)
  )
    return true;
  return false;
}

/** Recover and, importantly, reconcile the workflow association from the
 *  durable marker. A child id can be reused by a new manager/process, and a
 *  /new or /workflow command can replace the run without replacing the RPC
 *  id. Never return the old name/cwd merely because the id still exists. */
function wfInfoFromMarker(/** @type {any} */ childId, /** @type {any} */ run) {
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0 || !run) return null;
  if (run.command && !["workflow", "workflow-resume"].includes(run.command)) {
    wfRejectAssociation(childId, state.wfRuns.get(childId), false);
    state.wfRuns.delete(childId);
    invalidateWfDocs();
    return null;
  }
  const rawCommand =
    typeof run.commandArgs === "string"
      ? run.commandArgs
      : typeof run.prompt === "string"
        ? run.prompt
        : "";
  if ((run.command || /^\s*\//.test(rawCommand)) && !wfMarkerName(run)) {
    wfRejectAssociation(childId, state.wfRuns.get(childId), false);
    state.wfRuns.delete(childId);
    invalidateWfDocs();
    return null;
  }
  const markerKey = `${run.runId ?? ""}\0${run.sessionId ?? ""}`;
  const rejectedMarker = state.wfMarkerReject.get(childId);
  if (rejectedMarker !== undefined) {
    const separator = rejectedMarker.indexOf("\0");
    const rejectedRunId = rejectedMarker.slice(0, separator);
    const rejectedSessionId = rejectedMarker.slice(separator + 1);
    const runId = String(run.runId ?? "");
    const sessionId = String(run.sessionId ?? "");
    if (
      rejectedMarker === markerKey ||
      (!runId && !sessionId) ||
      (runId === rejectedRunId && !sessionId) ||
      (!runId && sessionId === rejectedSessionId)
    )
      return null;
    // A different run or session identity supersedes the rejected marker.
    state.wfMarkerReject.delete(childId);
  }
  const child = wfChildFor(childId);
  let known = state.wfRuns.get(childId);
  const previousKnown = known;
  const identityChanged = wfIdentityChanged(known, child, run);
  const freshLaunchWithoutMarkerId = Boolean(
    previousKnown?.launched &&
    !previousKnown.runId &&
    !run.runId &&
    (!run.sessionId || run.sessionId === previousKnown.sessionId) &&
    !wfChildReplacement(previousKnown, child, run),
  );
  if (identityChanged && !freshLaunchWithoutMarkerId) {
    state.wfRuns.delete(childId);
    invalidateWfDocs();
    // Do not immediately re-attach a marker which still names the old run
    // (or has no identity of its own) to the replacement child. A later
    // probe can recover a genuinely new marker once it is visible.
    const sameRun = Boolean(
      previousKnown?.runId &&
      run.runId &&
      previousKnown.runId === run.runId &&
      (!run.sessionId ||
        !previousKnown.sessionId ||
        previousKnown.sessionId === run.sessionId),
    );
    const sameSession = Boolean(
      !run.runId &&
      previousKnown?.sessionId &&
      run.sessionId &&
      previousKnown.sessionId === run.sessionId,
    );
    const noMarkerIdentity = !run.runId && !run.sessionId;
    known = null;
    if (sameRun || sameSession || noMarkerIdentity) {
      state.wfMarkerReject.set(childId, markerKey);
      return null;
    }
  }
  const markerName = wfMarkerName(run);
  const markerCwd =
    typeof run.cwd === "string" && run.cwd
      ? run.cwd
      : typeof child?.cwd === "string" && child.cwd
        ? child.cwd
        : known?.cwd || "";
  const runChanged = Boolean(
    known &&
    ((run.runId === null && known.runId) ||
      (known.runId && run.runId && known.runId !== run.runId)),
  );
  const docIdentityChanged = Boolean(
    known &&
    ((markerName && known.name !== markerName) ||
      (markerCwd && known.cwd !== markerCwd)),
  );
  if (
    runChanged ||
    (identityChanged && !freshLaunchWithoutMarkerId) ||
    docIdentityChanged
  )
    invalidateWfDocs();
  if ((runChanged || !known) && (!markerName || !markerCwd)) {
    if (known) state.wfRuns.delete(childId);
    return null;
  }
  const info = known
    ? { ...known }
    : {
        name: markerName,
        cwd: markerCwd,
        runId: null,
        sessionId: null,
        childPid: child?.pid ?? null,
        childCreatedAt: child?.createdAt ?? null,
        sessionFile: child?.sessionFile ?? null,
        sessionRevision: child?.sessionRevision ?? null,
      };
  info.name = markerName || info.name;
  info.cwd = markerCwd || info.cwd;
  info.runId = run.runId === null ? null : run.runId || info.runId || null;
  info.sessionId =
    run.sessionId === null
      ? (child?.sessionId ?? null)
      : run.sessionId || child?.sessionId || info.sessionId || null;
  info.childPid = child?.pid ?? info.childPid ?? null;
  info.childCreatedAt = child?.createdAt ?? info.childCreatedAt ?? null;
  info.sessionFile = child?.sessionFile ?? info.sessionFile ?? null;
  info.sessionRevision = child?.sessionRevision ?? info.sessionRevision ?? null;
  info.launched = Boolean(
    known?.launched &&
    !run.runId &&
    (!run.sessionId || run.sessionId === known.sessionId),
  );
  if (!info.name || !info.cwd) return null;
  state.wfRuns.set(childId, info);
  return info;
}

/** Reconcile all associations against the latest children snapshot before
 *  badges/rendering. Dead records are retained, so disappearance (rather
 *  than a dead status) is what removes an association here. */
function reconcileWfChildren(/** @type {any} */ children) {
  const seen = new Set();
  let changed = false;
  let associationsChanged = false;
  for (const child of children || []) {
    if (!child || typeof child !== "object") continue;
    const childId = Number(child.id);
    if (!Number.isInteger(childId) || childId <= 0) continue;
    seen.add(childId);
    const known = state.wfRuns.get(childId);
    if (!known) continue;
    if (wfIdentityChanged(known, child)) {
      wfRejectAssociation(childId, known);
      state.wfRuns.delete(childId);
      if (!known.launched) state.wfOptionalProbe = true;
      changed = true;
      associationsChanged = true;
      continue;
    }
    const identity = {
      childPid: child.pid ?? known.childPid ?? null,
      childCreatedAt: child.createdAt ?? known.childCreatedAt ?? null,
      sessionFile: Object.prototype.hasOwnProperty.call(child, "sessionFile")
        ? (child.sessionFile ?? null)
        : (known.sessionFile ?? null),
      sessionRevision: Object.prototype.hasOwnProperty.call(
        child,
        "sessionRevision",
      )
        ? (child.sessionRevision ?? null)
        : (known.sessionRevision ?? null),
      sessionId: Object.prototype.hasOwnProperty.call(child, "sessionId")
        ? (child.sessionId ?? null)
        : (known.sessionId ?? null),
    };
    for (const [key, value] of Object.entries(identity)) {
      if (known[key] !== value) {
        known[key] = value;
        changed = true;
      }
    }
  }
  for (const childId of [...state.wfRuns.keys()]) {
    if (!seen.has(childId)) {
      const known = state.wfRuns.get(childId);
      wfRejectAssociation(childId, known);
      state.wfRuns.delete(childId);
      if (known && !known.launched) state.wfOptionalProbe = true;
      changed = true;
      associationsChanged = true;
    }
  }
  if (changed) invalidateWfDocs();
  if (associationsChanged) state.wfPollRequestSeq += 1;
}

function wfPollCurrent(/** @type {any} */ childId, /** @type {any} */ pollId) {
  return (
    state.wfPollId === pollId &&
    state.wfPollChild === childId &&
    !state.wfPollStopped &&
    isChildOpen(childId)
  );
}

function scheduleWfPoll(
  /** @type {any} */ childId,
  /** @type {any} */ pollId,
  ms = state.wfPollMs,
) {
  if (!wfPollCurrent(childId, pollId)) return;
  if (state.wfTimer !== null) clearTimeout(state.wfTimer);
  state.wfTimer = setTimeout(() => {
    state.wfTimer = null;
    if (wfPollCurrent(childId, pollId)) void pollWfStatus(childId, pollId);
  }, ms);
}

function stopWfStrip() {
  state.wfPollId += 1;
  state.wfPollStopped = true;
  state.wfPollChild = null;
  if (state.wfTimer !== null) clearTimeout(state.wfTimer);
  state.wfTimer = null;
  state.wfPollInFlight.clear();
}

function noteChildSessionAction(/** @type {any} */ childId) {
  childId = Number(childId);
  if (!Number.isInteger(childId) || !isChildOpen(childId)) return;
  wfRejectAssociation(childId, state.wfRuns.get(childId), false);
  state.wfRuns.delete(childId);
  invalidateWfDocs();
  startWfStrip(childId, true);
}

function noteChildWorkflowPrompt(
  /** @type {any} */ childId,
  /** @type {any} */ text,
) {
  childId = Number(childId);
  if (
    !Number.isInteger(childId) ||
    !isChildOpen(childId) ||
    typeof text !== "string"
  )
    return;
  const command = text.trimStart().split(/\s+/, 1)[0];
  if (command === "/workflow" || command === "/workflow-resume") {
    wfRejectAssociation(childId, state.wfRuns.get(childId), false);
    // A new workflow command replaces the previous run association. Keep
    // polling as an explicitly requested run (optionalProbe=false), but do
    // not render the old name/cwd while the new marker is being written.
    state.wfRuns.delete(childId);
    invalidateWfDocs();
    state.wfOptionalProbe = false;
    startWfStrip(childId, false);
  } else if (["/new", "/resume", "/fork", "/clone"].includes(command)) {
    wfRejectAssociation(childId, state.wfRuns.get(childId), false);
    state.wfRuns.delete(childId);
    invalidateWfDocs();
    startWfStrip(childId, true);
  }
}

function startWfStrip(/** @type {any} */ childId, optionalProbe = false) {
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0) return;
  const known = state.wfRuns.get(childId);
  if (
    optionalProbe &&
    known &&
    !known.launched &&
    !state.lastChildren.some((c) => Number(c.id) === childId)
  ) {
    // A recovered association whose child disappeared is an ordinary
    // optional probe, not a newly launched run. Drop it before choosing
    // the polling policy; fresh launches retain their grace window.
    state.wfRuns.delete(childId);
    invalidateWfDocs();
  }
  if (state.wfTimer !== null) clearTimeout(state.wfTimer);
  state.wfTimer = null;
  const pollId = ++state.wfPollId;
  state.wfPollChild = childId;
  state.wfPollStopped = false;
  state.wfPollMs = 1000;
  state.wfPollInFlight.delete(childId);
  state.wfNoRunStreak = 0;
  state.wfSlowPolling = false;
  state.wfOptionalProbe = optionalProbe && !state.wfRuns.has(childId);
  if (state.wfOptionalProbe) workflowRunStrip.classList.add("hidden");
  else workflowRunStrip.classList.remove("hidden");
  workflowRunStrip.innerHTML =
    '<div class="wf-strip"><div class="wf-strip-h muted">⏳ starting…</div></div>';
  void pollWfStatus(childId, pollId);
}

/** Change the next poll's cadence. While a request is in flight the
 *  completion path schedules using this latest value, so there is no
 *  overlapping timer and no duplicate status request. */
function setWfPollMs(/** @type {any} */ childId, /** @type {any} */ ms) {
  if (!wfPollCurrent(childId, state.wfPollId)) return;
  state.wfPollMs = ms;
  if (!state.wfPollInFlight.has(childId)) {
    scheduleWfPoll(childId, state.wfPollId, ms);
  }
}

/** Record a no-run/transient poll and apply the optional-probe bound. */
function noteWfNoRun(/** @type {any} */ childId, transient = false) {
  const optional = state.wfOptionalProbe && !state.wfRuns.has(childId);
  state.wfNoRunStreak += 1;
  if (optional) {
    workflowRunStrip.classList.add("hidden");
  } else {
    workflowRunStrip.classList.remove("hidden");
    workflowRunStrip.innerHTML = transient
      ? '<div class="wf-strip"><div class="wf-strip-h muted">workflow status temporarily unavailable; retrying…</div></div>'
      : '<div class="wf-strip"><div class="wf-strip-h muted">no workflow run detected for this child yet</div></div>';
  }
  if (state.wfNoRunStreak < 3) return false;
  if (optional) {
    // Ordinary children get a bounded probe, not an endless getSessionId
    // IPC stream. Reopen the pane or send /workflow to start a fresh probe.
    stopWfStrip();
    workflowRunStrip.classList.add("hidden");
    return true;
  }
  if (!state.wfSlowPolling) {
    state.wfSlowPolling = true;
    state.wfPollMs = 5000;
  }
  return false;
}

async function pollWfStatus(
  /** @type {any} */ childId,
  pollId = state.wfPollId,
) {
  childId = Number(childId);
  if (!Number.isInteger(childId) || childId <= 0) return;
  if (!wfPollCurrent(childId, pollId)) return;
  const existing = state.wfPollInFlight.get(childId);
  if (existing) return existing;
  const requestSeq = ++state.wfPollRequestSeq;
  const promise = (async () => {
    try {
      const res = await postOp({ op: "workflow.status", child: childId });
      if (
        !wfPollCurrent(childId, pollId) ||
        requestSeq !== state.wfPollRequestSeq
      )
        return;
      if (!res.ok) {
        // Even an error envelope can carry an authoritative child record;
        // honor confirmed closure, but never infer it from the error text.
        if (
          res.probe === "closed" ||
          res.closed === true ||
          res.exited === true ||
          res.childStatus === "dead" ||
          res.childStatus === "closed"
        ) {
          const hadRun = state.wfRuns.delete(childId);
          if (hadRun) invalidateWfDocs();
          if (hadRun) {
            workflowRunStrip.classList.remove("hidden");
            workflowRunStrip.innerHTML =
              '<div class="wf-strip"><div class="wf-strip-h muted">child exited — no workflow marker</div></div>';
          } else workflowRunStrip.classList.add("hidden");
          stopWfStrip();
        }
        return; // transient HTTP/RPC failure: retry below
      }

      let childIdentityChanged = false;
      if (
        res.childStatus ||
        !wfNullish(res.childPid) ||
        !wfNullish(res.childCreatedAt) ||
        res.childSessionFile !== undefined ||
        res.childSessionRevision !== undefined ||
        res.sessionId !== undefined
      ) {
        const previous = wfChildFor(childId);
        const child = {
          ...(previous || { id: childId }),
          pid: res.childPid ?? previous?.pid,
          createdAt: res.childCreatedAt ?? previous?.createdAt,
          sessionFile:
            res.childSessionFile !== undefined
              ? res.childSessionFile
              : (previous?.sessionFile ?? null),
          sessionId:
            res.sessionId !== undefined
              ? res.sessionId
              : (previous?.sessionId ?? null),
          sessionRevision:
            res.childSessionRevision !== undefined
              ? res.childSessionRevision
              : (previous?.sessionRevision ?? null),
          status: res.childStatus ?? previous?.status,
        };
        if (
          state.openPane?.kind === "child" &&
          Number(state.openPane.id) === childId
        ) {
          state.openPane.child = child;
        }
        const index = state.lastChildren.findIndex(
          (c) => Number(c.id) === childId,
        );
        if (index >= 0) state.lastChildren[index] = child;
        const known = state.wfRuns.get(childId);
        childIdentityChanged = Boolean(
          known && wfIdentityChanged(known, child),
        );
        if (childIdentityChanged) invalidateWfDocs();
      }
      if (!res.run) {
        const known = state.wfRuns.get(childId);
        const sessionChanged =
          known &&
          res.sessionId &&
          known.sessionId !== res.sessionId &&
          (known.sessionId || known.runId || !known.launched);
        const revisionChanged =
          known &&
          !wfNullish(res.childSessionRevision) &&
          !wfNullish(known.sessionRevision) &&
          known.sessionRevision !== res.childSessionRevision;
        if (sessionChanged || revisionChanged || childIdentityChanged) {
          state.wfRuns.delete(childId);
          invalidateWfDocs();
        }
      }
      observeWfDocVersion(
        res.workflowVersion,
        res.run?.cwd || wfChildFor(childId)?.cwd,
        wfMarkerName(res.run),
      );
      const closed =
        res.probe === "closed" ||
        res.closed === true ||
        res.exited === true ||
        res.childStatus === "dead" ||
        res.childStatus === "closed";
      const run = res.run
        ? {
            ...res.run,
            sessionId:
              res.sessionId !== undefined ? res.sessionId : res.run.sessionId,
          }
        : null;
      if (!run) {
        if (closed) {
          const hadRun = state.wfRuns.delete(childId);
          if (hadRun) invalidateWfDocs();
          if (hadRun) {
            workflowRunStrip.classList.remove("hidden");
            workflowRunStrip.innerHTML =
              '<div class="wf-strip"><div class="wf-strip-h muted">child exited — no workflow marker</div></div>';
          } else {
            workflowRunStrip.classList.add("hidden");
          }
          stopWfStrip();
          return;
        }
        if (res.probe === "transient") {
          noteWfNoRun(childId, true);
          return;
        }
        noteWfNoRun(childId);
        return;
      }

      const info = wfInfoFromMarker(childId, run);
      const markerRejected = state.wfMarkerReject.has(childId);
      const nonWorkflowCommand =
        run.command && !["workflow", "workflow-resume"].includes(run.command);
      const invalidOptionalMarker =
        !info && state.wfOptionalProbe && !markerRejected;
      if (nonWorkflowCommand) {
        // A pipeline/session command is not a workflow run. This is an
        // authoritative marker, even if an earlier recovered association
        // made the probe look explicit.
        stopWfStrip();
        workflowRunStrip.classList.add("hidden");
        return;
      }
      if (invalidOptionalMarker) {
        if (state.wfOptionalProbe && !state.wfRuns.has(childId)) {
          stopWfStrip();
          workflowRunStrip.classList.add("hidden");
          return;
        }
        noteWfNoRun(childId);
        return;
      }
      if (markerRejected) {
        noteWfNoRun(childId);
        return;
      }
      state.wfNoRunStreak = 0;
      state.wfSlowPolling = false;
      state.wfPollMs = 1000;
      state.wfOptionalProbe = false;
      workflowRunStrip.classList.remove("hidden");
      const nodes = run.nodes && typeof run.nodes === "object" ? run.nodes : {};
      const doc = info ? await wfDocFor(info.cwd, info.name) : null;
      if (
        !wfPollCurrent(childId, pollId) ||
        requestSeq !== state.wfPollRequestSeq
      )
        return;
      const transcriptTarget = state.delegationTranscriptNode;
      if (transcriptTarget?.childId === childId) {
        const targetNode = nodes[transcriptTarget.nodeId];
        updateDelegationTranscriptNode(
          childId,
          transcriptTarget.nodeId,
          targetNode?.transcriptPaths ?? targetNode?.transcriptPath,
        );
      }
      const nodeIds =
        doc && doc.nodes && typeof doc.nodes === "object"
          ? Object.keys(doc.nodes)
          : Object.keys(nodes);
      const rows = nodeIds
        .map((id) => {
          const ns = nodes[id] || {};
          const status = ns.status || "pending";
          const icon = WF_STATUS_ICON[status] || "•";
          const paths = delegationTranscriptPaths(
            ns.transcriptPaths ?? ns.transcriptPath,
          );
          const title = ns.error
            ? esc(ns.error)
            : paths.length
              ? "open subagent transcript"
              : "";
          const rowClass = paths.length
            ? "wf-node-row wf-node-subagent"
            : "wf-node-row";
          const transcriptHint = paths.length
            ? `<span class="wf-node-transcript">transcript${paths.length > 1 ? ` (${paths.length})` : ""}</span>`
            : "";
          return `<div class="${rowClass}" role="${paths.length ? "button" : "presentation"}" tabindex="${paths.length ? "0" : "-1"}" data-node="${esc(id)}" data-paths="${esc(JSON.stringify(paths))}" title="${title}"><span class="wf-node-icon ${esc(status)}">${icon}</span><span class="wf-node-id">${esc(id)}</span>${transcriptHint}</div>`;
        })
        .join("");
      const terminal = ["ok", "failed", "rejected"].includes(run.status);
      workflowRunStrip.innerHTML =
        '<div class="wf-strip">' +
        `<div class="wf-strip-h"><b>${esc(info ? info.name : "workflow")}</b><span class="muted"> · run ${esc(run.runId || "?")}</span> · <span class="wf-strip-status ${esc(run.status)}">${esc(run.status)}</span></div>` +
        `<div class="wf-nodes">${rows}</div>` +
        (run.error ? `<div class="wf-strip-err">${esc(run.error)}</div>` : "") +
        "</div>";
      for (const row of workflowRunStrip.querySelectorAll(
        ".wf-node-subagent",
      )) {
        const openTranscript = () => {
          let paths;
          try {
            paths = delegationTranscriptPaths(
              JSON.parse(
                /** @type {HTMLElement} */ (row).dataset.paths || "[]",
              ),
            );
          } catch {
            paths = [];
          }
          openDelegationTranscript(
            paths,
            `${info ? info.name : "workflow"} · ${/** @type {HTMLElement} */ (row).dataset.node} transcript`,
            { childId, nodeId: /** @type {HTMLElement} */ (row).dataset.node },
          );
        };
        row.addEventListener("click", openTranscript);
        row.addEventListener("keydown", (event) => {
          if (
            /** @type {KeyboardEvent} */ (event).key === "Enter" ||
            /** @type {KeyboardEvent} */ (event).key === " "
          ) {
            event.preventDefault();
            openTranscript();
          }
        });
      }
      if (terminal && res.probe !== "transient" && !markerRejected) {
        // A terminal marker (or a confirmed closed child) is the only
        // normal reason to retire the timer. A transient getSessionId
        // failure may return a cached terminal marker; keep polling so a
        // replacement session/run can still be observed.
        stopWfStrip();
      }
    } catch {
      // postOp normally resolves an error envelope; this also covers a
      // malformed response without retiring the poll.
    } finally {
      if (wfPollCurrent(childId, pollId)) {
        scheduleWfPoll(childId, pollId, state.wfPollMs);
      }
    }
  })();
  state.wfPollInFlight.set(childId, promise);
  promise
    .finally(() => {
      if (state.wfPollInFlight.get(childId) === promise) {
        state.wfPollInFlight.delete(childId);
      }
    })
    .catch(() => {});
  return promise;
}

// Topbar wiring ───────────────────────────────────────────────────────────
wfDirSel.addEventListener("change", () => {
  wfDirCustom.value = "";
  loadWorkflows();
});
wfDirCustom.addEventListener("input", () => {
  clearTimeout(state.wfCustomTimer);
  state.wfCustomTimer = setTimeout(loadWorkflows, 300);
});
requiredElement("wfRefresh").addEventListener("click", () => {
  loadWorkflows();
});
requiredElement("wfNewBtn").addEventListener("click", () => {
  const cwd = wfDirValue();
  if (!cwd) {
    toast("choose a directory first");
    return;
  }
  window.open(wfEditorUrl(cwd), "_blank");
});
wfListBody.addEventListener("click", (e) => {
  const btn = /** @type {Element} */ (e.target).closest("button[data-wfa]");
  if (!btn) return;
  const cwd = wfDirValue();
  if (!cwd) return;
  const name = /** @type {HTMLButtonElement} */ (btn).dataset.wf;
  if (/** @type {HTMLButtonElement} */ (btn).dataset.wfa === "edit")
    window.open(wfEditorUrl(cwd, name), "_blank");
  else openWfRunDialog(cwd, name);
});
requiredElement("wfRunCancelBtn").addEventListener("click", closeWfRunDialog);
requiredElement("wfRunOkBtn").addEventListener("click", doWfRun);
wfRunArgs.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) doWfRun();
});

// Initial paint: the dir list fills on the first children poll; the list
// itself shows the "select a directory" row until one is chosen.
syncWfDirs();
void loadWorkflows();

// Test hooks: the test harness evals this classic script with
// `new Function(src)()`, so top-level names never reach the test's global
// scope. The pure policy + signature helper are exposed on window so the
// unit tests can exercise them directly (in the browser these assignments
// are inert — nothing else reads them).
window.computeTailSet = computeTailSet;
window.sig = sig;
window.__wf = {
  state,
  wfInfoFromMarker,
  wfDocFor,
  invalidateWfDocs,
  observeWfDocVersion,
  reconcileWfChildren,
  startWfStrip,
  stopWfStrip,
  pollWfStatus,
  setWfPollMs,
  openWfRunDialog,
  closeWfRunDialog,
  doWfRun,
  appendEntry,
  openDelegationTranscript,
  closeDelegationTranscript,
};
