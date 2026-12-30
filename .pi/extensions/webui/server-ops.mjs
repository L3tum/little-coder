/** Web-UI /api/ops registry: child RPC, fleet, owner, and workflow operations. */

/**
 * Build the operation registry from the server's focused adapters. Keeping
 * this dependency object explicit makes the RPC leaf independently testable
 * without changing the server's public composition-root API.
 * @param {any} deps
 */
export function buildOpRegistry(deps) {
  const {
    CHILD_OPS,
    TAIL_HISTORY_LIMIT,
    TAIL_REPLAY_BYTES,
    WORKFLOW_WEB_PREFLIGHT_PREFIX,
    addAllowedDir,
    asFailure,
    codeSnippetPalette,
    deadMemberSessionFile,
    deleteWorkflow,
    enqueueOp,
    expandHome,
    isAllowedDir,
    loadWorkflowWithScope,
    maxFanOutFor,
    ownerControls,
    projectWorkflowFileExists,
    projectWorkflowFileLoadable,
    randomBytes,
    readDelegationTranscript,
    readPasswordHash,
    removeAllowedDir,
    requireControls,
    requireWorkflowCwd,
    requireWorkflowName,
    rpcMgr,
    sanitizeErrorMessage,
    saveWorkflow,
    sendJson,
    starterTemplates,
    statSync,
    streamTicketTtlMs,
    streamTickets,
    streamTicketsMax,
    sweepStreamTickets,
    tailWindowEntries,
    tailers,
    usageError,
    validateWorkflow,
    visibleWorkflowList,
    workflowActionRefusal,
    workflowAgents,
    workflowDocVersion,
    workflowRunName,
    workflowRunStatus,
    workflowSessionChanged,
    workflowStatusGeneration,
    workflowStatusInFlight,
    workflowTreeVersion,
  } = deps;
  const registry = new Map();
  const scopes = new Set(["public", "owner", "manager"]);
  const add = (op, scope, handle, opts = {}) => {
    if (!scopes.has(scope))
      throw new Error(`op ${op}: missing or invalid authorization scope`);
    if (typeof handle !== "function")
      throw new Error(`op ${op}: handler must be a function`);
    if (registry.has(op)) throw new Error(`duplicate op: ${op}`);
    if (opts.direct && scope !== "public")
      throw new Error(`op ${op}: direct responses require public scope`);
    registry.set(op, {
      scope,
      handle,
      direct: opts.direct === true,
      guard: opts.guard,
      errorMaxLen: opts.errorMaxLen,
    });
  };

  const sessionChangingChildOps = new Set([
    "child_resume",
    "child_new_session",
    "child_switch_session",
    "child_fork",
    "child_clone",
    "child_close",
  ]);
  const childOpMayChangeSession = (op, body) => {
    if (sessionChangingChildOps.has(op)) return true;
    if (["child_prompt", "child_steer", "child_follow_up"].includes(op)) {
      return /^\s*\/(?:new|resume|fork|clone|workflow|workflow-resume)(?:\s|$)/.test(
        typeof body?.message === "string" ? body.message : "",
      );
    }
    return false;
  };
  const beginChildSessionChange = (body) => {
    const id = Number(body.id);
    // Invalidate only the in-flight generation here. The session/marker
    // cache is invalidated after a successful op below, so a validation
    // failure does not discard the last known good session identity.
    workflowStatusInFlight.delete(id);
    workflowStatusGeneration.set(
      id,
      (workflowStatusGeneration.get(id) ?? 0) + 1,
    );
  };
  const invalidateChildSession = async (body, preserveMarker = false) => {
    beginChildSessionChange(body);
    try {
      if (workflowSessionChanged) {
        await workflowSessionChanged(body.id, { preserveMarker });
      } else {
        rpcMgr?.invalidateSessionId?.(body.id);
      }
    } catch {
      // Session invalidation is best-effort; the manager's own revision
      // still protects the next status probe.
    }
  };

  // RPC child operations share the same manager gate and error
  // envelope as the hand-written operations. Spawn/resume retain
  // their larger stderr-tail error cap.
  for (const [op, childOp] of Object.entries(CHILD_OPS)) {
    add(
      op,
      "manager",
      async (body, snap) => {
        const changesSession = childOpMayChangeSession(op, body);
        if (changesSession) beginChildSessionChange(body);
        const result = await childOp(body, rpcMgr, snap);
        if (
          ["child_prompt", "child_steer", "child_follow_up"].includes(op) &&
          result &&
          typeof result === "object" &&
          result.sent === false
        )
          throw new Error("child prompt was not sent");
        if (changesSession) {
          await invalidateChildSession(body, op === "child_close");
        }
        return result;
      },
      {
        errorMaxLen:
          op === "child_spawn" || op === "child_resume" ? 2000 : undefined,
      },
    );
  }

  const handle_untail = async (body, snap, res) => {
    const pid = body.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      sendJson(res, 400, {
        ok: false,
        error: "pid must be a positive integer",
      });
      return;
    }
    if (body.op === "untail") {
      tailers.untail(pid);
      sendJson(res, 200, { ok: true, tailed: tailers.tailedPids() });
      return;
    }
    // tail: the member must be live; reply with bounded history
    // (last 200 entries) when its session file already exists.
    const member = snap.members.find((m) => m.pid === pid);
    if (!member) {
      // Late re-attach after child close: a closed member's entry
      // lingers in the RAW state file until dead-pid reaping, and its
      // transcript is frozen — answer with a one-shot bounded file
      // replay (last ≤512 KB window, last 200 entries) instead of a
      // 400, so the pane shows the final transcript. NO live tailer
      // is started (the file will not grow; sync() would stop it
      // anyway). A pid with no raw entry at all stays a 400.
      const deadFile = deadMemberSessionFile(pid);
      if (deadFile) {
        let history = [];
        try {
          const st = statSync(deadFile);
          const entries = tailWindowEntries(
            deadFile,
            st.size,
            TAIL_REPLAY_BYTES,
          );
          history = (entries ?? []).slice(-TAIL_HISTORY_LIMIT);
        } catch {
          // file vanished in the meantime → empty history
        }
        sendJson(res, 200, {
          ok: true,
          history,
          ready: true,
          historyLimit: TAIL_HISTORY_LIMIT,
          tailed: tailers.tailedPids(),
        });
        return;
      }
      sendJson(res, 400, {
        ok: false,
        error: "pid is not a live fleet member",
      });
      return;
    }
    const { history, ready } = tailers.tail(
      pid,
      member.sessionFile,
      member.token,
    );
    sendJson(res, 200, {
      ok: true,
      history,
      ready,
      historyLimit: TAIL_HISTORY_LIMIT,
      tailed: tailers.tailedPids(),
    });
    return;
  };

  add("tail", "public", handle_untail, { direct: true });
  add("untail", "public", handle_untail, { direct: true });
  // ── P3: abort / compact an ATTACHED TUI member (via its ops queue —
  //    index.ts pops these and applies them on that member's own retained
  //    ctx). The owner has first-class owner_control stop/compact instead. ──
  const handle_compact = async (body, snap, res) => {
    const pid = body.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      sendJson(res, 400, {
        ok: false,
        error: "pid must be a positive integer",
      });
      return;
    }
    const member = snap.members.find((m) => m.pid === pid);
    if (!member) {
      sendJson(res, 400, {
        ok: false,
        error: "pid is not a live fleet member",
      });
      return;
    }
    // Non-TUI members never consume the ops queue — child_* ops only
    // (web-rpc) / no ops path (print subagents).
    if (member.mode !== "tui") {
      sendJson(res, 400, {
        ok: false,
        error:
          "only attached TUI members can be driven via the web-UI ops queue (web-rpc children use the child_* ops; subagents have no ops path)",
      });
      return;
    }
    // Same snapshot-sourced instance-token validation as send (see
    // there): delivery-time check under the lock, not browser trust.
    const queued = await enqueueOp(
      pid,
      { op: body.op },
      {
        token: member.token,
      },
    );
    if (!queued.ok) {
      sendJson(res, 400, {
        ok: false,
        error: sanitizeErrorMessage(queued.error ?? "enqueue failed"),
      });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  };

  add("abort", "public", handle_compact, { direct: true });
  add("compact", "public", handle_compact, { direct: true });
  const handle_send = async (body, snap, res) => {
    const pid = body.pid;
    const text = body.text;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      sendJson(res, 400, {
        ok: false,
        error: "pid must be a positive integer",
      });
      return;
    }
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: "text must be a non-empty string",
      });
      return;
    }
    // Rule 6, defense-in-depth: a slash command is never silently
    // delivered to an attached TUI member (the client pre-refuses too).
    if (text.trimStart().startsWith("/")) {
      sendJson(res, 400, {
        ok: false,
        error:
          "slash commands can't be sent to a TUI member — run it in that terminal",
      });
      return;
    }
    // The owner's own session is prompted in its terminal (the UI hides
    // the composer for the owner; owner controls are the owner_* ops) —
    // never queue a send against the owner's own pid. Checked BEFORE
    // the live-member lookup: the owner is not necessarily in the
    // members list, and the owner refusal must not masquerade as a
    // "not a live fleet member" error.
    if (pid === process.pid) {
      sendJson(res, 400, {
        ok: false,
        error:
          "the owner's own session is prompted in its terminal — use the owner controls",
      });
      return;
    }
    const member = snap.members.find((m) => m.pid === pid);
    if (!member) {
      sendJson(res, 400, {
        ok: false,
        error: "pid is not a live fleet member",
      });
      return;
    }
    // Non-TUI members never consume the ops queue (web-rpc: unbounded
    // state-file growth — drive them via the child_* ops; print/
    // subagent: no ops path at all).
    if (member.mode !== "tui") {
      sendJson(res, 400, {
        ok: false,
        error:
          "only attached TUI members can be driven via the web-UI ops queue (web-rpc children use the child_* ops; subagents have no ops path)",
      });
      return;
    }
    const deliverAs =
      body.deliverAs === "steer" || body.deliverAs === "followUp"
        ? body.deliverAs
        : undefined;
    // The token comes FROM THIS SNAPSHOT (the server's own state read —
    // the browser sends only the pid) and is re-validated under the
    // shared lock at delivery time: a recycled pid that re-registered
    // with a new token between the snapshot and the locked write is
    // refused ("member token mismatch"), not misdelivered.
    const queued = await enqueueOp(
      pid,
      {
        op: "send",
        text,
        ...(deliverAs ? { deliverAs } : {}),
      },
      { token: member.token },
    );
    if (!queued.ok) {
      sendJson(res, 400, {
        ok: false,
        error: sanitizeErrorMessage(queued.error ?? "enqueue failed"),
      });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  };

  add("send", "public", handle_send, { direct: true });
  // ── B3: SSE stream ticket — mint a short-lived ONE-SHOT ticket the
  //    browser exchanges for a single /events connection (EventSource
  //    cannot set headers; a credential must not sit in a URL).
  //    No owner/mgr gate: any authenticated API client may mint — the
  //    server only runs in the owner process anyway. The browser
  //    re-mints on every (re)connect, so the ticket is consumed.
  //    S1: sweep expired tickets here (not only in the gates — with
  //    no password set the gate never reaches the sweep) and cap the
  //    pending count; each live SSE connection holds at most one
  //    pending ticket, so a 429 only fires on a mint-loop DoS. ──
  const handle_stream_ticket = async (_body, _snap, res) => {
    sweepStreamTickets();
    if (streamTickets.size >= streamTicketsMax) {
      sendJson(res, 429, {
        ok: false,
        error: "too many pending stream tickets",
      });
      return;
    }
    const ticket = randomBytes(32).toString("hex");
    streamTickets.set(ticket, Date.now() + streamTicketTtlMs);
    // `passwordSet` is the TRUST-MODEL fact the dashboard banner needs
    // (replacing the old "did I ever type a password" guess — the
    // client no longer stores anything to guess from). Leaking it here
    // is nothing new: reaching this op already proves whether the
    // password gate is open (any caller could learn it by probing for
    // a 401). Paths readable only post-auth / post-open-gate.
    sendJson(res, 200, {
      ok: true,
      ticket,
      ttlMs: streamTicketTtlMs,
      // undefined means credential state is unknown/malformed, not that
      // no password is set. Never advertise the open (false) trust model
      // for that state; a valid record and an unknown state both require
      // authentication.
      passwordSet: readPasswordHash() !== null,
    });
    return;
  };

  add("stream_ticket", "public", handle_stream_ticket, { direct: true });
  // ── P3: owner controls (model / thinking / tools / rename / compact / stop) ──
  const handle_owner_control = async (body) => {
    const name = body.name;
    switch (name) {
      case "stop":
        return ownerControls.stop();
      case "compact":
        return ownerControls.compact();
      case "set_model":
        return await ownerControls.setModel(body.provider, body.modelId);
      case "set_thinking":
        return ownerControls.setThinking(body.level);
      case "set_tools":
        return ownerControls.setTools(body.tools);
      case "rename":
        // `sessionName`, NOT `name`: `name` is the discriminator this
        // op already consumed (the client used to send it twice and
        // the second value won, so rename always fell through to
        // "unknown control"). Args get their own field, exactly like
        // set_model's provider/modelId and set_thinking's level.
        return ownerControls.rename(body.sessionName);
      case "quit":
        return ownerControls.quit();
      default:
        throw new Error(`unknown control: ${name}`);
    }
  };

  add("owner_control", "owner", handle_owner_control, {
    guard: requireControls,
  });
  const handle_owner_models = async () => {
    return await ownerControls.listModels();
  };

  add("owner_models", "owner", handle_owner_models, {
    guard: requireControls,
  });
  const handle_owner_thinking = async () => {
    return ownerControls.getThinking();
  };

  add("owner_thinking", "owner", handle_owner_thinking, {
    guard: requireControls,
  });
  const handle_owner_tools = async () => {
    return ownerControls.getTools();
  };

  add("owner_tools", "owner", handle_owner_tools, { guard: requireControls });
  const handle_owner_usage = async () => {
    return {
      usage: ownerControls.usage(),
      isIdle: ownerControls.isIdle(),
    };
  };

  add("owner_usage", "owner", handle_owner_usage, { guard: requireControls });
  const handle_owner_commands = async () => {
    return { commands: ownerControls.commands() };
  };

  add("owner_commands", "owner", handle_owner_commands, {
    guard: requireControls,
  });
  // ── P3: spawn whitelist + session resume picker ──
  const handle_dirs = async () => {
    return { dirs: rpcMgr.listAllowedDirs() };
  };

  add("dirs", "manager", handle_dirs);
  const handle_add_dir = async (body) => {
    if (!addAllowedDir) throw new Error("dir management unavailable");
    if (typeof body.dir !== "string" || !body.dir.trim())
      throw usageError("dir");
    // Over-broad allow roots: with NO dashboard password the loopback
    // API is open, so allowlisting `/` or `/home` would extend spawn
    // access to OTHER users' home dirs — refuse those two roots
    // unless a password is set (an explicit, authenticated owner
    // choice authorizes the broad scope). A specific user dir
    // (/home/<user>, ~) is unaffected: it is the owner's own space.
    if (readPasswordHash() === null) {
      const d = expandHome(body.dir.trim()).replace(/\/+$/, "") || "/";
      if (d === "/" || d === "/home") {
        throw new Error(
          "refusing to allowlist / or /home without a dashboard password — that would subsume other users' home dirs; set one with /web-ui-password first (a specific dir like /home/<user> is fine without one)",
        );
      }
    }
    const r = await addAllowedDir(body.dir);
    if (!r.ok) throw new Error(r.error);
    return { ok: true };
  };

  add("add_dir", "manager", handle_add_dir);
  const handle_remove_dir = async (body) => {
    if (!removeAllowedDir) throw new Error("dir management unavailable");
    if (typeof body.dir !== "string" || !body.dir.trim())
      throw usageError("dir");
    const r = await removeAllowedDir(body.dir);
    if (!r.ok) throw new Error(r.error);
    return { ok: true };
  };

  add("remove_dir", "manager", handle_remove_dir);
  const handle_sessions = async (body) => {
    // B5 (L1): refuse a session-file listing for a cwd outside the
    // spawn allowlist — the browser must not be a session indexer
    // for arbitrary local directories. listSessions receives the
    // already-expanded cwd (its internal expandHome is a no-op on
    // an absolute path). Awaited: the wired manager lists sessions
    // via fs/promises, so the capped I/O never blocks the owner
    // event loop.
    const cwd = expandHome(body.cwd);
    if (!isAllowedDir(cwd, rpcMgr.listAllowedDirs())) {
      throw new Error("directory is not on the web-UI spawn allowlist");
    }
    return { sessions: await rpcMgr.listSessions(cwd) };
  };

  add("sessions", "manager", handle_sessions);
  // ── Workflows (user-defined agent pipelines — docs/workflows.md) ──
  // All owner-gated. The dir-touching ops (list/get/save/delete/
  // agents/run) route cwd through requireWorkflowCwd (allowlist-
  // verified). Validation without cwd stays pure; with cwd it resolves
  // the same trust-gated workflow settings as the TUI. Status resolves
  // the newest run-state marker for a web-UI child via the injected
  // callback.
  const handle_workflow_list = async (body, snap) => {
    const cwd = requireWorkflowCwd(snap, body.cwd);
    return {
      workflows: await visibleWorkflowList(cwd),
      workflowVersion: workflowTreeVersion(cwd),
    };
  };

  add("workflow.list", "manager", handle_workflow_list);
  const handle_workflow_get = async (body, snap) => {
    const cwd = requireWorkflowCwd(snap, body.cwd);
    const name = requireWorkflowName(body);
    const resolved = loadWorkflowWithScope(cwd, name);
    if (!resolved) {
      // A malformed project-only file is still a real, explicitly
      // deletable project entry. Apply the open trust gate before
      // returning the empty document; an untrusted project must not turn
      // that entry into a silent global/bundled fallback.
      if (projectWorkflowFileExists(cwd, name)) {
        const refusal = await workflowActionRefusal(
          cwd,
          name,
          "project",
          "open",
        );
        if (refusal) throw new Error(refusal);
      }
      return {
        workflow: null,
        scope: null,
        workflowVersion: workflowDocVersion(cwd, name),
      };
    }
    const refusal = await workflowActionRefusal(
      cwd,
      name,
      resolved.scope,
      "open",
    );
    if (refusal) throw new Error(refusal);
    return {
      workflow: resolved.doc,
      scope: resolved.scope,
      workflowVersion: workflowDocVersion(cwd, name),
    };
  };

  add("workflow.get", "manager", handle_workflow_get);
  const handle_workflow_validate = async (body, snap) => {
    // No cwd = pure validation (the original standalone API). The web
    // editor sends cwd, which both allowlists the project and resolves
    // its trust-gated maxFanOut through workflow-gates.ts.
    const cwd =
      typeof body.cwd === "string" && body.cwd.trim()
        ? requireWorkflowCwd(snap, body.cwd)
        : null;
    const v = validateWorkflow(body.doc, {
      maxFanOut: await maxFanOutFor(cwd, body),
    });
    if (!v.ok) throw new Error(asFailure(v).errors.join("; "));
    return { ok: true, workflow: v.workflow };
  };

  add("workflow.validate", "owner", handle_workflow_validate);
  const handle_workflow_save = async (body, snap) => {
    const cwd = requireWorkflowCwd(snap, body.cwd);
    const name = requireWorkflowName(body);
    // A web save always creates/updates the PROJECT override. Resolve
    // the source scope for the trust gate (global/bundled remain visible
    // in an untrusted project, but saving still writes project scope).
    const existing = loadWorkflowWithScope(cwd, name);
    const scope = existing?.scope || "project";
    // Validate FIRST (the shared validator is the single source of
    // truth with the runner): an invalid doc never touches disk.
    const v = validateWorkflow(body.doc, {
      maxFanOut: await maxFanOutFor(cwd, body),
    });
    if (!v.ok) throw new Error(asFailure(v).errors.join("; "));
    const refusal = await workflowActionRefusal(cwd, name, scope, "save");
    if (refusal) throw new Error(refusal);
    // Explicit project scope also makes a bundled source a project
    // override; bundled package files are never modified.
    const saved = saveWorkflow(cwd, { ...body.doc, name }, "project");
    if (!saved.ok) throw new Error(asFailure(saved).error);
    return {
      ok: true,
      path: saved.path,
      workflowVersion: workflowDocVersion(cwd, name),
    };
  };

  add("workflow.save", "manager", handle_workflow_save);
  const handle_workflow_delete = async (body, snap) => {
    const cwd = requireWorkflowCwd(snap, body.cwd);
    const name = requireWorkflowName(body);
    const resolved = loadWorkflowWithScope(cwd, name);
    const projectFileExists = projectWorkflowFileExists(cwd, name);
    // A malformed project override still owns the name in the listing,
    // even when a global/bundled fallback loads. Delete that override
    // first instead of accidentally deleting the fallback document.
    const scope =
      projectFileExists && !projectWorkflowFileLoadable(cwd, name)
        ? "project"
        : (resolved?.scope ?? (projectFileExists ? "project" : null));
    if (!scope) throw new Error("not found");
    const refusal = await workflowActionRefusal(cwd, name, scope, "delete");
    if (refusal) throw new Error(refusal);
    // Delete exactly the governing file. A malformed project-only file
    // has no loaded document but still has an explicit project target;
    // bundled package files remain read-only.
    const del = deleteWorkflow(cwd, name, scope);
    if (!del.ok) throw new Error(asFailure(del).error);
    return { ok: true, workflowVersion: workflowDocVersion(cwd, name) };
  };

  add("workflow.delete", "manager", handle_workflow_delete);
  const handle_workflow_agents = async (body, snap) => {
    const cwd = requireWorkflowCwd(snap, body.cwd);
    if (!workflowAgents) throw new Error("workflow agent catalog unavailable");
    const agents = await workflowAgents(cwd);
    return { agents: Array.isArray(agents) ? agents : [] };
  };

  add("workflow.agents", "manager", handle_workflow_agents);
  const handle_workflow_templates = async () => {
    // Pure: the bundled starter templates + code-snippet palette (the
    // editor needs them without duplicating the shared core into the
    // browser).
    return {
      templates: starterTemplates(),
      snippets: codeSnippetPalette(),
    };
  };

  add("workflow.templates", "owner", handle_workflow_templates);
  const handle_workflow_run = async (body, snap) => {
    const cwd = requireWorkflowCwd(snap, body.cwd);
    const name = requireWorkflowName(body);
    let resolved = null;
    let preflightError = null;
    let argsJson = "";
    try {
      resolved = loadWorkflowWithScope(cwd, name);
      // Keep the canonical trust gate, but do not reject before spawn:
      // the child carries this failure through the durable preflight
      // wrapper and therefore gets a runId + start/end/failed marker.
      const refusal = await workflowActionRefusal(
        cwd,
        name,
        resolved?.scope || null,
        "run",
      );
      if (refusal) {
        preflightError = { error: refusal, level: "warning" };
      } else {
        if (!resolved) throw new Error(`workflow "${name}" not found`);
        const valid = validateWorkflow(resolved.doc, {
          maxFanOut: await maxFanOutFor(cwd, body),
        });
        if (!valid.ok) throw new Error(asFailure(valid).errors.join("; "));
        // Args: a plain string → string object (or absent). JSON is
        // embedded in the run prompt verbatim — no whitespace in
        // JSON.stringify output, so the prompt's single-token JSON parse
        // in the /workflow command stays unambiguous.
        if (body.args !== undefined) {
          if (
            !body.args ||
            typeof body.args !== "object" ||
            Array.isArray(body.args)
          )
            throw new Error('args must be a JSON object, e.g. {"q":"..."}');
          const flat = Object.create(null);
          for (const [k, val] of Object.entries(body.args)) {
            if (typeof val !== "string")
              throw new Error(`arg ${k}: value must be a string`);
            flat[k] = val;
          }
          argsJson = ` ${JSON.stringify(flat)}`;
        }
      }
    } catch (err) {
      preflightError = {
        error: err instanceof Error ? err.message : String(err),
        level: "error",
      };
    }
    if (preflightError) {
      argsJson = ` ${WORKFLOW_WEB_PREFLIGHT_PREFIX}${JSON.stringify(preflightError)}`;
    }
    // Spawn a web-UI child whose INITIAL PROMPT runs the workflow (or
    // records the validation failure). The child pane shows the
    // transcript; workflow.status reads its durable marker.
    const child = await rpcMgr.spawnChild({
      cwd,
      initialPrompt: `/workflow ${name}${argsJson}`,
    });
    return {
      ok: true,
      childId: child.id,
      pid: child.pid,
      sessionFile: child.sessionFile ?? null,
      workflowVersion: workflowDocVersion(cwd, name),
      ...(preflightError ? { preflightError: preflightError.error } : {}),
    };
  };

  add("workflow.run", "manager", handle_workflow_run);
  const handle_workflow_status = async (body) => {
    if (!workflowRunStatus) throw new Error("workflow status unavailable");
    const childId = Number(body.child);
    if (!Number.isInteger(childId) || childId <= 0)
      throw new Error("child: a valid child id is required");

    let raw;
    let callbackFailed = false;
    for (;;) {
      const generation = workflowStatusGeneration.get(childId) ?? 0;
      let pending = workflowStatusInFlight.get(childId);
      if (!pending) {
        pending = Promise.resolve().then(() => workflowRunStatus(childId));
        workflowStatusInFlight.set(childId, pending);
        // Settle-based cleanup keeps the entry alive for every waiter.
        // Deleting it in each waiter's finally would let a third request
        // start a duplicate probe before the other waiters resume.
        pending
          .finally(() => {
            if (workflowStatusInFlight.get(childId) === pending) {
              workflowStatusInFlight.delete(childId);
            }
          })
          .catch(() => {});
      }
      try {
        raw = await pending;
        callbackFailed = false;
      } catch {
        // A rejected probe is transient, not proof that the child exited.
        // Keep the response envelope successful so the browser schedules
        // its next poll; listChildren below can still confirm closure.
        raw = null;
        callbackFailed = true;
      }
      if (generation !== (workflowStatusGeneration.get(childId) ?? 0)) {
        // A session/run-changing child op superseded this callback. Join
        // the new generation instead of returning the old session's marker.
        callbackFailed = false;
        continue;
      }
      break;
    }

    // Older embedders return the marker directly. The owner additionally
    // returns {run, probe, sessionId}; accept both without changing the
    // legacy callback contract.
    const detailed =
      raw &&
      typeof raw === "object" &&
      Object.prototype.hasOwnProperty.call(raw, "run") &&
      (Object.prototype.hasOwnProperty.call(raw, "probe") ||
        Object.prototype.hasOwnProperty.call(raw, "sessionId"));
    const run = detailed ? raw.run : raw;
    const hasDetailedSession =
      detailed && Object.prototype.hasOwnProperty.call(raw, "sessionId");
    let records = [];
    try {
      records = rpcMgr?.listChildren?.() ?? [];
    } catch {
      records = [];
    }
    const child =
      (Array.isArray(records) ? records : []).find(
        (c) => c && Number(c.id) === childId,
      ) ?? null;
    const closing = child?.status === "closing";
    const closed = Boolean(
      child &&
      (child.status === "dead" ||
        child.exited === true ||
        (child.closed === true && !closing) ||
        child.status === "closed"),
    );
    const callbackProbe = callbackFailed
      ? "transient"
      : detailed
        ? ["ok", "transient", "closed"].includes(raw.probe)
          ? raw.probe
          : "transient"
        : "ok";
    // A close request is still in flight until the exit event. Do not let
    // an older callback's closed result stop polling prematurely.
    const probe = closed
      ? "closed"
      : closing && callbackProbe === "closed"
        ? "transient"
        : callbackProbe;
    const sessionId = hasDetailedSession
      ? typeof raw.sessionId === "string" && raw.sessionId
        ? raw.sessionId
        : null
      : (child?.sessionId ?? null);
    const runCwd =
      typeof run?.cwd === "string"
        ? run.cwd
        : typeof child?.cwd === "string"
          ? child.cwd
          : null;
    const runName = workflowRunName(run);
    let workflowVersion = null;
    if (runCwd) {
      try {
        workflowVersion = runName
          ? workflowDocVersion(runCwd, runName)
          : workflowTreeVersion(runCwd);
      } catch {
        workflowVersion = null;
      }
    }
    return {
      run: run ?? null,
      probe,
      ...(hasDetailedSession || sessionId || child
        ? { sessionId: sessionId ?? null }
        : {}),
      ...(child
        ? {
            childStatus: child.status,
            childPid: child.pid,
            childCreatedAt: child.createdAt,
            childSessionFile: child.sessionFile ?? null,
            childSessionRevision:
              typeof child.sessionRevision === "number"
                ? child.sessionRevision
                : null,
          }
        : {}),
      ...(closed || (probe === "closed" && !closing) ? { exited: true } : {}),
      ...(runCwd ? { workflowVersion } : {}),
    };
  };

  add("workflow.status", "owner", handle_workflow_status);

  // A delegation/workflow ledger entry points at a persisted subagent
  // sidecar. The owner injects the path validator + bounded reader so the
  // browser can open that transcript without receiving an arbitrary-file
  // read API (and without reading a multi-GB session whole).
  const handle_delegation_transcript = async (body) => {
    if (!readDelegationTranscript)
      throw new Error("delegation transcript reader unavailable");
    const transcript = await readDelegationTranscript(body.path);
    if (!transcript) throw new Error("delegation transcript not found");
    return transcript;
  };
  add("delegation.transcript", "owner", handle_delegation_transcript);

  // ── P3: web-UI child lifecycle ──
  const handle_children = async () => {
    // SECURITY: the rolling stderrTail is arbitrary CHILD output —
    // run it through the SAME sanitizeErrorMessage as the error
    // paths before it is surfaced (path-like tokens → <path>).
    // The sanitizer's whitespace collapse turns the tail's newlines
    // into single spaces — INTENTIONAL (the browser renders the
    // tail as one line; pinned by the children-op test). It is
    // already length-capped at the manager (STDERR_TAIL_MAX), so
    // sanitize with the tail's own length as the cap: mask, don't
    // truncate.
    const children = rpcMgr.listChildren().map((c) =>
      typeof c.stderrTail === "string" && c.stderrTail.length > 0
        ? {
            ...c,
            stderrTail: sanitizeErrorMessage(c.stderrTail, c.stderrTail.length),
          }
        : c,
    );
    return {
      children,
      allowedDirs: rpcMgr.listAllowedDirs(),
    };
  };

  add("children", "manager", handle_children);
  return registry;
}
