#!/usr/bin/env node
// scripts/workflows-e2e.mjs — Workflows E2E: drive a REAL `little-coder --mode rpc`
// child through the rpc-children manager, send the real `/workflow <name>`
// slash command, and assert the full unattended gate path:
//
//   1. The child boots and SELF-REGISTERS as a "web-rpc" fleet member
//      reporting parentPid = this process (the same spawn guard as
//      webui-child-e2e — LITTLE_CODER_WEB_CHILD / LITTLE_CODER_OWNER_PID).
//   2. The workflow runner writes the on-disk run marker
//      <delegations>/<session>/<runId>/state.json (command "workflow",
//      status "running", per-node progress map) — the exact file the web
//      dashboard's run-status strip polls.
//   3. The gate node's ui.select surfaces through the extension_ui_request
//      forwarding: pendingExtRequests() contains a "select" request whose
//      title carries the gate prompt — the regression guard for the
//      extension_ui_request → child_ext_pending path.
//   4. Answering "Approve" lets the run reach the terminal "ok" state:
//      every node row records "ok" and the runner persists result.md with
//      the terminal node output.
//   5. The workflow-as-command binding lifecycle runs end to end on the
//      SAME live child: /register-workflow-command persists the `command`
//      field and the bound command runs through the single-arg shorthand
//      (`/quick hello - world` → msg="hello - world" → result.md carries
//      "echo:hello - world"); /unregister-workflow-command removes the
//      field, and the session KEEPS the live binding (pi has no
//      unregister API — the field removal takes effect at next load).
//   6. /register-workflow-tool + /unregister-workflow-tool persist and
//      remove the `tool` / `toolDescription` fields (tool execution is
//      unit-tested; here we verify the real child's persistence path).
//
// No LLM is used: the workflow is code → gate → code, and neither the
// code nodes nor the gate path call the agent (an unconfigured model is
// not an excuse). Hermetic: fleet state lives in a throwaway
// $PI_CODING_AGENT_DIR and the delegation sidecar root is redirected with
// LITTLE_CODER_DELEGATIONS_DIR.
//
// Exit 0 = PASS, 1 = FAIL.

const GLOBAL_WALL_CLOCK_MS = 240_000;

import {
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import {
  armAlarm,
  freshTmpDir,
  makeAgentDir,
  makeHarness,
  waitFor,
} from "./_lib/webui-e2e.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, "..", "bin", "little-coder.mjs");

// Throwaway agent dir so fleet state never touches the real agent dir.
const tmpAgent = makeAgentDir("lc-workflows-e2e-agent-");
process.env.PI_CODING_AGENT_DIR = tmpAgent;

const { log, fail, pass, isFailed } = makeHarness("[e2e]");

// Load the manager (TS) + shared state/sidecar modules the same way the
// extension host does — via jiti.
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createRpcChildManager } = jiti(
  join(HERE, "..", ".pi", "extensions", "webui", "rpc-children.ts"),
);
const { readMembers } = jiti(
  join(HERE, "..", ".pi", "extensions", "_shared", "webui-state.mjs"),
);
// The sidecar session dir is sanitized by the RUNNER via delegation-log's
// safeFilePart — import the SAME implementation so the e2e and the runner
// agree on the on-disk path.
const { safeFilePart } = jiti(
  join(HERE, "..", ".pi", "extensions", "_shared", "delegation-log.ts"),
);
// The trust store keys entries by the CANONICAL (realpath) absolute path —
// import the same canonicalRepoKey so the e2e grants trust under the exact
// key the gate's ancestor walk will look up.
const { canonicalRepoKey } = jiti(
  join(HERE, "..", ".pi", "extensions", "_shared", "project-trust.mjs"),
);

runE2E(createRpcChildManager, readMembers);

/**
 * @typedef {object} WorkflowMarker
 * @property {string} runId
 * @property {string} [command]
 * @property {string} [status]
 * @property {string} [commandArgs]
 * @property {string} [updatedAt]
 * @property {Record<string, { status?: string }>} [nodes]
 * @typedef {object} WorkflowDef
 * @property {string} [command]
 * @property {string} [tool]
 * @property {string} [toolDescription]
 */

/**
 * @param {typeof import("../.pi/extensions/webui/rpc-children.ts").createRpcChildManager} createRpcChildManager
 * @param {typeof import("../.pi/extensions/_shared/webui-state.mjs").readMembers} readMembers
 */
async function runE2E(createRpcChildManager, readMembers) {
  const start = Date.now();
  /** @type {string[]} */
  const sectionsReached = [];
  /** @param {string} label */
  const tmark = (label) => {
    sectionsReached.push(label);
    log(`t=+${((Date.now() - start) / 1000).toFixed(1)}s ${label}`);
  };
  const globalAlarm = armAlarm(GLOBAL_WALL_CLOCK_MS, () => {
    fail(`global wall-clock bound (${GLOBAL_WALL_CLOCK_MS / 1000} s) exceeded`);
    log("sections reached so far: " + sectionsReached.join(", "));
    process.exit(1);
  });

  const tmp = freshTmpDir("lc-workflows-e2e-");
  const allowed = join(tmp, "allowed");
  const proj = join(allowed, "proj");
  // Delegation sidecar root redirected into the throwaway tree (the child
  // receives this via its spawn env).
  const tmpDeleg = join(tmp, "delegations");
  mkdirSync(tmpDeleg, { recursive: true });

  // The workflow under test, in PROJECT scope (loaded from
  // <proj>/.little-coder/workflows/): code → gate → code. The gate is
  // where the unattended-UX path lives; approving it lets the run reach
  // the terminal "ok" state (the code nodes thread the value through).
  const workflowName = "stamp-flow";
  const workflowFile = join(
    proj,
    ".little-coder",
    "workflows",
    workflowName + ".json",
  );
  // The project-scope workflows gate requires a trust decision; hermetic trust lives in the throwaway agent dir.
  writeFileSync(
    join(tmpAgent, "trust.json"),
    JSON.stringify({ [canonicalRepoKey(proj)]: true }),
  );
  const wf = {
    name: workflowName,
    version: 1,
    nodes: {
      stamp: { type: "code", code: "(ctx) => 'stamped'" },
      ok: { type: "gate", prompt: "ok?" },
      done: { type: "code", code: "(ctx) => 'done:' + ctx.inputs.ok" },
    },
    edges: [
      { from: "stamp", to: "ok" },
      { from: "ok", to: "done" },
    ],
  };
  const mgr = createRpcChildManager({
    listAllowedDirs: () => [allowed],
    execPath: process.execPath,
    launcherPath: LAUNCHER,
    env: {
      PI_CODING_AGENT_DIR: tmpAgent,
      LITTLE_CODER_DELEGATIONS_DIR: tmpDeleg,
      PI_SUBAGENT_DEPTH: undefined,
      LITTLE_CODER_SUBAGENT: undefined,
    },
  });

  let id = 0;
  try {
    // 1. Spawn a real child in the (missing, allowed) proj dir.
    if (existsSync(proj))
      fail(
        "spawn cwd already exists before spawn; missing-cwd check is vacuous",
      );
    const t0 = Date.now();
    const spawned = await mgr.spawnChild({ cwd: proj });
    id = spawned.id;
    log(`child ready in ${Date.now() - t0}ms (id=${id} pid=${spawned.pid})`);
    if (spawned.pid > 0) pass("child booted and reached ready");
    else fail("child not ready");
    if (existsSync(proj)) pass("spawn created the missing cwd (mkdir -p)");
    else fail("spawn did not create the missing cwd: " + proj);

    // Publish the project fixture only after the missing-cwd assertion.
    writeJson(workflowFile, wf);

    // 2. The child must SELF-REGISTER as a web-rpc fleet member reporting
    //    parentPid = this process.
    const member = await waitForFleetMember(readMembers);
    if (member) pass("child self-registered as web-rpc fleet member");
    else
      fail(
        "no web-rpc fleet member with parentPid=" +
          process.pid +
          " — LITTLE_CODER_WEB_CHILD / LITTLE_CODER_OWNER_PID spawn env broken?",
      );
    tmark("member registered");

    // 3. Send the real slash command (fire-and-forget: the prompt response
    //    waits for the whole turn, which includes the GATE — exactly what
    //    we are about to answer).
    mgr.prompt(id, `/workflow ${workflowName}`).catch(() => {});

    // The sidecar session dir is keyed by the CHILD's session id, sanitized
    // exactly like the runner does (same safeFilePart implementation).
    const sessionId = await waitForChildSessionId(mgr, id, spawned.sessionFile);
    if (sessionId) pass("child session id resolved: " + sessionId);
    else fail("could not resolve the child's session id");
    const sessionDir = join(tmpDeleg, safeFilePart(sessionId ?? ""));

    // 4. The run marker appears: <delegations>/<session>/<runId>/state.json.
    const marker = await findWorkflowMarker(
      sessionDir,
      (m) => m.command === "workflow",
    );
    if (marker)
      pass(
        "run marker written (runId=" +
          marker.runId +
          " status=" +
          marker.status +
          ")",
      );
    else
      fail(
        "no workflow run marker under " +
          sessionDir +
          " — /workflow command not expanded, runner crashed, or sidecar path moved",
      );
    if (marker && marker.nodes && typeof marker.nodes.stamp === "object")
      pass("marker carries the per-node progress map (dashboard strip input)");
    else fail("marker has no per-node progress map");
    tmark("marker found");

    // 5. The gate request SURFACES through the extension_ui_request
    //    forwarding as a pending "select".
    const req = await waitFor(
      () => {
        const list = mgr
          .pendingExtRequests(id)
          .filter((r) => r && r.method === "select");
        return list[0] ?? null;
      },
      { timeoutMs: 30000, intervalMs: 200 },
    );
    if (req)
      pass("gate surfaced as pendingExtRequests select (id=" + req.id + ")");
    else
      fail(
        "no pending extension_ui_request (select) — the extension_ui_request → child_ext_pending forwarding is broken",
      );
    if (req && typeof req.title === "string" && req.title.includes("ok?"))
      pass("select title carries the rendered gate prompt");
    else fail("select request missing the gate prompt title");
    if (req) {
      const options = /** @type {Array<string | { label?: string }>} */ (
        Array.isArray(req.options) ? req.options : []
      );
      const opts = options.map((o) => (typeof o === "string" ? o : o?.label));
      if (opts.includes("Approve") && opts.includes("Reject"))
        pass("select offers Approve/Reject");
      else
        fail("select options missing Approve/Reject: " + JSON.stringify(opts));
    }

    // 6. Answer "Approve" → the run must reach the terminal "ok" state.
    if (req) {
      const ok = mgr.respondExtension(id, req.id, { value: "Approve" });
      if (ok) pass("respondExtension accepted the Approve answer");
      else fail("respondExtension rejected the answer");
    }
    const terminal = await findWorkflowMarker(
      sessionDir,
      (m) => m.command === "workflow" && m.status === "ok",
    );
    if (terminal) pass("run reached 'ok' (marker terminal)");
    else fail("marker never reached 'ok' after the Approve answer");
    if (
      terminal?.nodes?.ok?.status === "ok" &&
      terminal.nodes.stamp?.status === "ok" &&
      terminal.nodes.done?.status === "ok"
    )
      pass("node rows: stamp=ok, ok=ok, done=ok");
    else fail("node rows wrong: " + JSON.stringify(terminal?.nodes ?? null));

    // 7. On success the runner persists result.md with ALL terminal node
    //    outputs (here: the single sink `done`, whose value threads the
    //    gate's value through the upstream code node).
    const resultFile = terminal
      ? join(sessionDir, safeFilePart(terminal.runId), "result.md")
      : null;
    const resultText =
      resultFile && existsSync(resultFile)
        ? readFileSync(resultFile, "utf8")
        : null;
    if (resultText && resultText.includes("done:stamped"))
      pass("result.md persisted with the terminal node output");
    else
      fail("result.md missing or missing the terminal output: " + resultFile);
    tmark("gate answered, run ok");

    // 8. Workflow-as-command binding lifecycle on the SAME live child.
    // Fire-and-forget prompts + def-file polling (the turn may not settle
    // while the model is unconfigured; the handler's def write is the
    // ordering point).
    const quickName = "quick-echo";
    const quickFile = join(
      proj,
      ".little-coder",
      "workflows",
      quickName + ".json",
    );
    writeJson(quickFile, {
      name: quickName,
      version: 1,
      args: {
        msg: {
          type: "string",
          required: true,
          description: "The message to echo",
        },
      },
      nodes: {
        echo: { type: "code", code: "(ctx) => 'echo:' + ctx.args.msg" },
      },
      edges: [],
    });

    // 8a. Register → the `command` field is persisted in the def.
    mgr
      .prompt(id, `/register-workflow-command ${quickName} quick`)
      .catch(() => {});
    const boundDef = await waitForWorkflowField(
      quickFile,
      (d) => d.command === "quick",
    );
    if (boundDef) pass("command binding persisted (command=quick)");
    else fail("command binding not persisted after /register-workflow-command");

    // 8b. The bound command runs through the single-arg shorthand on the
    //     LIVE registration (registered by the handler, not the load scan).
    mgr.prompt(id, "/quick hello - world").catch(() => {});
    const quickRun = await findWorkflowMarker(
      sessionDir,
      (m) =>
        m.command === "workflow" &&
        m.status === "ok" &&
        m.commandArgs === quickName,
    );
    const quickResult = quickRun
      ? join(sessionDir, safeFilePart(quickRun.runId), "result.md")
      : null;
    const quickText =
      quickResult && existsSync(quickResult)
        ? readFileSync(quickResult, "utf8")
        : null;
    if (quickText && quickText.includes("echo:hello - world"))
      pass(
        "bound command ran via the single-arg shorthand (echo:hello - world)",
      );
    else fail("bound command run missing/wrong: " + (quickText ?? quickResult));
    tmark("bound command run ok");

    // 8c. Unregister → field removed + persisted; the session keeps the
    //     live binding (pi has no command-unregister API).
    mgr.prompt(id, `/unregister-workflow-command ${quickName}`).catch(() => {});
    const unboundDef = await waitForWorkflowField(
      quickFile,
      (d) => !("command" in d),
    );
    if (unboundDef) pass("command binding removed + persisted");
    else fail("command field still present after /unregister-workflow-command");

    mgr.prompt(id, "/quick still alive").catch(() => {});
    const quickRun2 = await findWorkflowMarker(
      sessionDir,
      (m) =>
        m.command === "workflow" &&
        m.status === "ok" &&
        m.commandArgs === quickName &&
        m.runId !== quickRun?.runId,
    );
    const quickResult2 = quickRun2
      ? join(sessionDir, safeFilePart(quickRun2.runId), "result.md")
      : null;
    const quickText2 =
      quickResult2 && existsSync(quickResult2)
        ? readFileSync(quickResult2, "utf8")
        : null;
    if (quickText2 && quickText2.includes("echo:still alive"))
      pass("session kept the live binding after unregister (until restart)");
    else
      fail(
        "live binding not retained after unregister: " +
          (quickText2 ?? quickResult2),
      );

    // 8d. Tool binding persistence (execution itself is unit-tested).
    mgr
      .prompt(
        id,
        `/register-workflow-tool ${quickName} quick_tool Echoes a message`,
      )
      .catch(() => {});
    const toolDef = await waitForWorkflowField(
      quickFile,
      (d) =>
        d.tool === "quick_tool" && d.toolDescription === "Echoes a message",
    );
    if (toolDef) pass("tool binding persisted (tool=quick_tool + description)");
    else fail("tool binding not persisted after /register-workflow-tool");
    mgr.prompt(id, `/unregister-workflow-tool ${quickName}`).catch(() => {});
    const toolUnbound = await waitForWorkflowField(
      quickFile,
      (d) => !("tool" in d) && !("toolDescription" in d),
    );
    if (toolUnbound) pass("tool binding removed + persisted");
    else fail("tool fields still present after /unregister-workflow-tool");
    tmark("bindings lifecycle done");

    // 9. close → the child exits.
    mgr.closeChild(id);
    const exited = await waitForExit(mgr, id);
    if (exited) pass("child exited on close");
    else fail("child did not exit on close");
    tmark("close done");
  } finally {
    clearTimeout(globalAlarm);
    mgr.close();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(tmpAgent, { recursive: true, force: true });
  }
  log(isFailed() ? "RESULT: FAIL" : "RESULT: PASS");
  process.exit(isFailed() ? 1 : 0);
}

// ── helpers ────────────────────────────────────────────────────────────────

/** @param {string} path @param {unknown} obj */
function writeJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

/** @param {typeof import("../.pi/extensions/_shared/webui-state.mjs").readMembers} readMembers @param {number} [timeoutMs] */
async function waitForFleetMember(readMembers, timeoutMs = 20000) {
  return waitFor(
    () => {
      const members = readMembers() ?? [];
      // State file mid-write: readMembers throws — waitFor swallows and
      // retries.
      return (
        members.find(
          (x) => x && x.mode === "web-rpc" && x.parentPid === process.pid,
        ) ?? null
      );
    },
    { timeoutMs, intervalMs: 500 },
  );
}

/**
 * @param {import("../.pi/extensions/webui/rpc-children.ts").RpcChildManager} mgr
 * @param {number} id
 * @param {string | null} sessionFileHint
 * @param {number} [timeoutMs]
 * @returns {Promise<string | null>}
 */
async function waitForChildSessionId(
  mgr,
  id,
  sessionFileHint,
  timeoutMs = 15000,
) {
  const fallback =
    sessionFileHint && sessionFileHint.endsWith(".jsonl")
      ? sessionFileHint.slice(0, -".jsonl".length).split("/").pop()
      : null;
  const v = await waitFor(
    async () => {
      try {
        const s = await mgr.getSessionId(id);
        if (s && typeof s === "string") return s;
      } catch {
        /* child mid-boot — retry */
      }
      return null;
    },
    { timeoutMs, intervalMs: 250 },
  );
  return v ?? fallback ?? null;
}

/**
 * Poll <sessionDir>/<runId>/state.json for a RunState matching `pred`.
 * Returns the first (most recently updated) matching marker or null on
 * timeout. Malformed JSON mid-write is swallowed and retried.
 */
/**
 * @param {string} sessionDir
 * @param {(marker: WorkflowMarker) => boolean} pred
 * @param {number} [timeoutMs]
 * @returns {Promise<WorkflowMarker | null>}
 */
async function findWorkflowMarker(sessionDir, pred, timeoutMs = 30000) {
  const found = await waitFor(
    () => {
      /** @type {import("node:fs").Dirent[]} */
      let entries;
      try {
        entries = readdirSync(sessionDir, { withFileTypes: true });
      } catch {
        return null; // session dir not created yet
      }
      /** @type {WorkflowMarker | null} */
      let best = null;
      let bestAt = 0;
      let bestName = "";
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const p = join(sessionDir, e.name, "state.json");
        try {
          const m = JSON.parse(readFileSync(p, "utf8"));
          if (
            m &&
            typeof m === "object" &&
            typeof m.updatedAt === "string" &&
            pred(m)
          ) {
            const at = Date.parse(m.updatedAt);
            // Mirrors newestWorkflowRunMarkerMeta: newer updatedAt wins; on
            // EQUAL timestamps the lexicographically greater run-dir name
            // wins (deterministic, not readdir order).
            if (at > bestAt || (at === bestAt && e.name > bestName)) {
              bestAt = at;
              bestName = e.name;
              best = m;
            }
          }
        } catch {
          /* mid-write — retry on next poll */
        }
      }
      return best;
    },
    { timeoutMs, intervalMs: 250 },
  );
  return found ?? null;
}

/**
 * Poll the workflow def file at `defFile` until `pred(doc)` is truthy.
 * Returns the matching doc or null on timeout. Mid-write JSON is
 * swallowed and retried.
 */
/**
 * @param {string} defFile
 * @param {(def: WorkflowDef) => boolean} pred
 * @param {number} [timeoutMs]
 * @returns {Promise<WorkflowDef | null>}
 */
async function waitForWorkflowField(defFile, pred, timeoutMs = 30000) {
  const found = await waitFor(
    () => {
      try {
        const d = JSON.parse(readFileSync(defFile, "utf8"));
        return pred(d) ? d : null;
      } catch {
        return null; // missing / mid-write — retry
      }
    },
    { timeoutMs, intervalMs: 250 },
  );
  return found ?? null;
}

/** @param {import("../.pi/extensions/webui/rpc-children.ts").RpcChildManager} mgr @param {number} id @param {number} [timeoutMs] */
async function waitForExit(mgr, id, timeoutMs = 15000) {
  const v = await waitFor(
    () => {
      const c = mgr.listChildren().find((x) => x.id === id);
      return !c || c.status === "dead" ? true : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
  return v === true;
}
