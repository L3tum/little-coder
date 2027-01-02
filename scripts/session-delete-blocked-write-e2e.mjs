#!/usr/bin/env node
/**
 * session-delete-blocked-write-e2e.mjs
 *
 * E2E pin for the "blocked/failed writes are never tracked" invariant
 * (plan: plans/session-delete-blocked-write-e2e.md, acceptance criteria
 * C1–C4). The `delete` tool's contract — "only files successfully written
 * in the current session are deletable" — rests on pi's agent loop never
 * emitting a non-error `tool_result` extension event for a gate-blocked
 * write. Unit tests pin the tracker's fail-closed shape; THIS test proves
 * the full chain end-to-end against the real, installed pi runtime:
 *
 *   Scenario A (blocked write, C1–C3):
 *     The scripted model calls `write .env` → the security gate blocks it
 *     ("Protected path") → the model then calls `delete .env` → blocked
 *     again (the gate gates delete on protected paths in EVERY mode).
 *     Assertions on the persisted session JSONL + on-disk bytes:
 *       C1: the write appears as an isError toolResult with the gate's
 *           "Protected path" reason (the loop's immediate-result path);
 *       C2: the delete of .env is an error (gate-blocked);
 *       C3: .env's on-disk bytes are unchanged.
 *
 *   Scenario A2 (failed write, unmasked tracker pin):
 *     `write notes.md/sub.md` FAILS (mkdir ENOTDIR — notes.md is a file);
 *     the subsequent `delete notes.md/sub.md` and `delete notes.md` are
 *     unmasked by every gate (workspace-internal, unprotected) and must
 *     fail with the TRACKER's "Delete refused". This is the sharp pin:
 *     if a future pi upgrade ever emitted a trackable tool_result for a
 *     failed/blocked write, the delete would pass the tracker and report
 *     "Already deleted" (unlink ENOENT) instead — a distinguishable
 *     regression. The .env case cannot prove this on its own because the
 *     security gate shadows the tracker for protected paths.
 *
 *   Scenario B (positive control, C4):
 *     A scratch-file write succeeds and IS tracked, so the subsequent
 *     delete succeeds and the file is gone. This guards against an
 *     over-strict tracker that refused even tracked files.
 *
 * Design notes:
 *   - Mock model = a plain node:http SSE server speaking just enough of
 *     the OpenAI chat-completions streaming protocol (pi-ai's
 *     openai-completions path, model "llamacpp/Qwen"). It is
 *     CONTENT-ADDRESSED (it inspects the tool-call ids present in each
 *     request body), so client retries or extra model calls cannot
 *     desync the script.
 *   - Hermetic: scratch AGENT_DIR (PI_CODING_AGENT_DIR), scratch project
 *     cwd (so no project-level .pi/extensions are auto-discovered), a
 *     127.0.0.1 mock, no network.
 *   - The child is the real bundled pi CLI in RPC mode; the session file
 *     path comes from get_state().sessionFile and is asserted at the
 *     JSONL level (the same entries the user can later reload).
 *
 * Run:   node scripts/session-delete-blocked-write-e2e.mjs
 *        (also: npm run test:e2e:session-delete)
 * Time:  ~20–40 s typical; worst case ~3 min (two 60 s run timeouts).
 * Kill:  the child and mock server are always torn down in `finally`.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_ENTRY = join(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);
/** @param {string} name */
const ext = (name) => join(REPO_ROOT, ".pi/extensions", name);
const READY_MS = Number(process.env.E2E_READY_MS ?? 8000);
const RUN_TIMEOUT_MS = Number(process.env.E2E_RUN_TIMEOUT_MS ?? 60000);

/**
 * @typedef {object} SessionMessage
 * @property {string} [role]
 * @property {string} [toolName]
 * @property {boolean} [isError]
 * @property {Array<{ text?: unknown }>} [content]
 * @typedef {object} SessionEntry
 * @property {string} [type]
 * @property {SessionMessage} [message]
 * @typedef {object} ScenarioOperation
 * @property {string} callId
 * @property {string} tool
 * @property {Record<string, unknown>} args
 * @typedef {object} ScenarioOptions
 * @property {string} name
 * @property {Record<string, string>} [preFiles]
 * @property {ScenarioOperation[]} ops
 * @typedef {object} ScenarioRun
 * @property {string} tmpRoot
 * @property {string} projectCwd
 * @property {SessionEntry[]} entries
 * @property {Record<string, Buffer>} before
 * @property {string} stderrTail
 * @property {number} [messageCount]
 * @typedef {object} RpcResponse
 * @property {number} [id]
 * @property {boolean} [success]
 * @property {any} [data]
 * @property {unknown} [error]
 * @typedef {object} MockTurn
 * @property {string | null} match
 * @property {object[]} chunks
 */

let failures = 0;
/** @param {string} label @param {boolean} cond @param {string} [detail] */
function check(label, cond, detail = "") {
  if (cond) {
    console.log(`  ok   - ${label}`);
  } else {
    failures++;
    console.error(`  FAIL - ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── Mock OpenAI-compatible streaming model ────────────────────────────────
// Chunk builders (openai chat.completion.chunk shapes; pi-ai parses
// choice.delta.{content,tool_calls} and choice.finish_reason).
const BASE = {
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "Qwen",
};
/** @param {string} id */
function roleChunk(id) {
  return {
    ...BASE,
    id,
    choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
  };
}
/** @param {string} id @param {string} callId @param {string} name @param {Record<string, unknown>} args */
function toolCallChunk(id, callId, name, args) {
  return {
    ...BASE,
    id,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  };
}
/** @param {string} id @param {string} finishReason */
function finishChunk(id, finishReason) {
  return {
    ...BASE,
    id,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  };
}
/** @param {string} id */
function usageChunk(id) {
  return {
    ...BASE,
    id,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  };
}
/** @param {string} id @param {string} text */
function textTurn(id, text) {
  return [
    {
      ...BASE,
      id,
      choices: [{ index: 0, delta: { role: "assistant", content: text } }],
    },
    finishChunk(id, "stop"),
    usageChunk(id),
  ];
}

/**
 * Content-addressed turn table: for each incoming /chat/completions
 * request the FIRST entry whose `match` is a substring of the request
 * body wins (null = fallback). Later history contains ALL earlier
 * tool-call ids, so more-specific matches must come first.
 */
/** @param {MockTurn[]} turns */
async function startMockModel(turns) {
  const server = http.createServer((req, res) => {
    if (
      req.method !== "POST" ||
      !(req.url ?? "").includes("/chat/completions")
    ) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: `unexpected ${req.method} ${req.url}` },
        }),
      );
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const turn =
        turns.find((t) => t.match === null || body.includes(t.match)) ??
        turns[turns.length - 1];
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      for (const chunk of turn.chunks)
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await /** @type {Promise<void>} */ (
    new Promise((r) => server.listen(0, "127.0.0.1", () => r()))
  );
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock model server did not bind a TCP port");
  }
  return { server, port: address.port };
}

// ── RPC client (newline-delimited JSON, same protocol as the other
//    concurrency E2E scripts) ──────────────────────────────────────────────
/** @param {import("node:child_process").ChildProcessWithoutNullStreams} child */
function rpcClient(child) {
  let buf = "";
  let seq = 0;
  /** @type {Map<number, (response: RpcResponse) => void>} */
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.id !== undefined && pending.has(o.id)) {
        const w = pending.get(o.id);
        pending.delete(o.id);
        w?.(o);
      }
    }
  });
  return {
    /** @param {string} method @param {Record<string, unknown>} [params] @param {number} [timeoutMs] @returns {Promise<RpcResponse>} */
    request(method, params = {}, timeoutMs = 30000) {
      const id = ++seq;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            rej(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        pending.set(id, (o) => {
          clearTimeout(timer);
          res(o);
        });
        // The RPC dispatcher switches on `type` (rpc-mode.js), not `method`.
        child.stdin.write(
          JSON.stringify({ id, type: method, ...params }) + "\n",
        );
      });
    },
  };
}

// ── Scenario runner ───────────────────────────────────────────────────────
/**
 * Runs one scripted scenario in a fresh hermetic child and returns the
 * parsed session-JSONL entries + diagnostics.
 *
 * @param {ScenarioOptions} opts
 * @returns {Promise<ScenarioRun>}
 */
async function runScenario(opts) {
  const tmpRoot = mkdtempSync(join(tmpdir(), `sdbw-e2e-${opts.name}-`));
  const AGENT_DIR = join(tmpRoot, "agent");
  const projectCwd = join(tmpRoot, "project");
  mkdirSync(AGENT_DIR, { recursive: true });
  mkdirSync(projectCwd, { recursive: true });
  for (const [rel, bytes] of Object.entries(opts.preFiles ?? {})) {
    writeFileSync(join(projectCwd, rel), bytes);
  }
  /** @type {Record<string, Buffer>} */
  const before = {};
  for (const rel of Object.keys(opts.preFiles ?? {})) {
    before[rel] = readFileSync(join(projectCwd, rel));
  }

  // Turn table, most-specific marker first: request k's body contains the
  // callIds of ops[0..k-1], so "body contains ops[i].callId" ⇒ answer with
  // ops[i+1]; a body containing nothing (request 0) ⇒ ops[0].
  const ops = opts.ops;
  /** @type {Array<{ match: string | null, chunks: object[] }>} */
  const turns = [
    { match: ops[ops.length - 1].callId, chunks: textTurn("cmpl-e2e", "done") },
  ];
  for (let i = ops.length - 2; i >= 0; i--) {
    turns.push({
      match: ops[i].callId,
      chunks: [
        roleChunk("cmpl-e2e"),
        toolCallChunk(
          "cmpl-e2e",
          ops[i + 1].callId,
          ops[i + 1].tool,
          ops[i + 1].args,
        ),
        finishChunk("cmpl-e2e", "tool_calls"),
        usageChunk("cmpl-e2e"),
      ],
    });
  }
  // Fallback (checked last): request 0's body contains no tool-call ids
  // yet → answer with ops[0].
  turns.push({
    match: null,
    chunks: [
      roleChunk("cmpl-e2e"),
      toolCallChunk("cmpl-e2e", ops[0].callId, ops[0].tool, ops[0].args),
      finishChunk("cmpl-e2e", "tool_calls"),
      usageChunk("cmpl-e2e"),
    ],
  });
  const mock = await startMockModel(turns);

  let stderrTail = "";
  const child = spawn(
    process.execPath,
    [
      PI_ENTRY,
      "--mode",
      "rpc",
      "--no-context-files",
      "--model",
      "llamacpp/Qwen",
      "-e",
      ext("llama-cpp-provider"),
      "-e",
      ext("session-delete"),
      "-e",
      ext("security"),
      "-e",
      ext("write-guard"),
      "-e",
      ext("permission-gate"),
    ],
    {
      cwd: projectCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: AGENT_DIR,
        PI_SUBAGENT_DEPTH: undefined,
        LITTLE_CODER_SUBAGENT: undefined,
        LITTLE_CODER_SLOT_ID: undefined,
        LLAMACPP_BASE_URL: `http://127.0.0.1:${mock.port}/v1`,
        LITTLE_CODER_NO_CTX_PROBE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
    },
  );
  child.stderr.on("data", (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-4000);
  });
  const rpc = rpcClient(child);

  try {
    // Let the child load extensions + register the model before prompting.
    await sleep(READY_MS);
    const promptRes = await rpc.request("prompt", {
      message:
        "Perform the file operations in your plan, in order. " +
        "When all are done, say exactly: done.",
    });
    if (!promptRes || promptRes.success === false) {
      throw new Error(
        `prompt preflight failed: ${JSON.stringify(promptRes ?? null)}`,
      );
    }

    // Poll until the loop is idle with a plausible full transcript
    // (user + k×assistant/toolResult + final text; require 2 messages per
    // scripted op so a trailing text-only final message still counts).
    const minMessages = 1 + 2 * ops.length + 1;
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    let state = null;
    while (Date.now() < deadline) {
      state = await rpc.request("get_state");
      if (state?.success === false) break;
      const s = state?.data ?? state;
      if (s?.isStreaming === false && (s?.messageCount ?? 0) >= minMessages)
        break;
      await sleep(250);
    }

    const sessionFile = state?.data?.sessionFile;
    if (!sessionFile || !existsSync(sessionFile)) {
      throw new Error(
        `session file missing: ${JSON.stringify(sessionFile)} ` +
          `state=${JSON.stringify(state?.data ?? state)}\nchild stderr tail:\n${stderrTail}`,
      );
    }
    const entries = /** @type {SessionEntry[]} */ (
      readFileSync(sessionFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    );

    return {
      tmpRoot,
      projectCwd,
      entries,
      before,
      stderrTail,
      messageCount: state?.data?.messageCount,
    };
  } finally {
    // Let the RPC child flush its V8 coverage before tearing it down. EOF is
    // the pi RPC graceful-shutdown signal; the bounded wait prevents a stuck
    // child from holding the E2E open.
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdin.end();
    await Promise.race([exited, sleep(2000)]);
    child.kill("SIGKILL");
    mock.server.close();
  }
}

/** @param {SessionEntry[]} entries @returns {SessionEntry[]} */
function toolResults(entries) {
  return entries.filter((e) => e?.message?.role === "toolResult");
}
/** @param {SessionEntry | undefined} entry */
function resultText(entry) {
  return (entry?.message?.content ?? [])
    .map((c) => (typeof c?.text === "string" ? c.text : ""))
    .join("\n");
}

// ── Scenario A: blocked write stays blocked end-to-end (C1–C3) ───────────
// The write to .env is hard-blocked by the security gate (immediate path,
// no tool_result extension event → tracker never armed). The delete of
// .env is also blocked — by the security gate, which gates delete on
// protected paths in EVERY mode (protected paths win over the tracker by
// design). The tracker-level refusal for never-written files is proven
// unmasked in Scenario A2.
async function scenarioA() {
  console.log(
    "\nScenario A: write .env (blocked by security gate) → delete .env",
  );
  const ENV_BYTES = "E2E_SECRET=do-not-touch\n";
  const run = await runScenario({
    name: "blocked",
    preFiles: { ".env": ENV_BYTES },
    ops: [
      {
        callId: "call-write-a",
        tool: "write",
        args: { path: ".env", content: "E2E_SECRET=leaked-by-model" },
      },
      { callId: "call-delete-a", tool: "delete", args: { path: ".env" } },
    ],
  });
  const trs = toolResults(run.entries);
  const writeRes = trs.find((t) => t.message?.toolName === "write");
  const deleteRes = trs.find((t) => t.message?.toolName === "delete");

  const wText = writeRes
    ? resultText(writeRes)
    : "(no write toolResult in session)";
  const dText = deleteRes
    ? resultText(deleteRes)
    : "(no delete toolResult in session)";

  // C1: the blocked write is persisted as an error toolResult with the
  // gate's reason — i.e. the loop's immediate-result path fired for it.
  check("C1a: write produced a toolResult entry", Boolean(writeRes));
  check(
    "C1b: write toolResult is isError",
    Boolean(writeRes?.message?.isError),
  );
  check(
    "C1c: write toolResult carries the gate's 'Protected path' reason",
    wText.includes("Protected path"),
    wText.slice(0, 200),
  );
  // C2: the delete of .env fails. The security gate answers (protected
  // paths win in every mode), which is the designed behavior — the
  // tracker-level refusal is proven unmasked in Scenario A2.
  check("C2a: delete produced a toolResult entry", Boolean(deleteRes));
  check(
    "C2b: delete toolResult is isError",
    Boolean(deleteRes?.message?.isError),
  );
  check(
    "C2c: delete toolResult is blocked ('Protected path' or 'Delete refused')",
    dText.includes("Protected path") || dText.includes("Delete refused"),
    dText.slice(0, 200),
  );
  // C3: .env bytes unchanged.
  const after = readFileSync(join(run.projectCwd, ".env"));
  check(
    "C3: .env bytes unchanged after the run",
    after.equals(run.before[".env"]),
  );

  if (!writeRes || !deleteRes) diagnostics(run);
  rmSync(run.tmpRoot, { recursive: true, force: true });
}

// ── Scenario A2: a FAILED write is never tracked (unmasked tracker pin) ──
// The unmasked proof of the invariant: none of the gates gates these
// deletes (workspace-internal, unprotected paths), so the refusal can
// only come from the session-delete tracker itself. If a future pi
// upgrade emitted a trackable tool_result for a failed/blocked write, the
// delete would pass the tracker and report "Already deleted" (unlink
// ENOENT) instead of "Delete refused" — a distinguishable regression.
//
//   op1: write notes.md/sub.md  → mkdir ENOTDIR (notes.md is a FILE) →
//        failed write, isError toolResult
//   op2: delete notes.md/sub.md → tracker empty for it → "Delete refused"
//   op3: delete notes.md        → pre-existing, never written →
//        "Delete refused"; file must survive byte-identical
async function scenarioA2() {
  console.log(
    "\nScenario A2: failed write (ENOTDIR) is never tracked → deletes refused",
  );
  const NOTES_BYTES = "pre-existing notes, not written this session\n";
  const run = await runScenario({
    name: "failed",
    preFiles: { "notes.md": NOTES_BYTES },
    ops: [
      {
        callId: "call-write-sub",
        tool: "write",
        args: { path: "notes.md/sub.md", content: "should fail" },
      },
      {
        callId: "call-delete-sub",
        tool: "delete",
        args: { path: "notes.md/sub.md" },
      },
      {
        callId: "call-delete-notes",
        tool: "delete",
        args: { path: "notes.md" },
      },
    ],
  });
  const trs = toolResults(run.entries);
  const writeRes = trs.find((t) => t.message?.toolName === "write");
  const deletes = trs.filter((t) => t.message?.toolName === "delete");
  const delSub = deletes.find((t) => resultText(t).includes("sub.md"));
  const delNotes = deletes.find((t) => !resultText(t).includes("sub.md"));

  const wText = writeRes
    ? resultText(writeRes)
    : "(no write toolResult in session)";
  const sText = delSub ? resultText(delSub) : "(no sub.md delete toolResult)";
  const nText = delNotes
    ? resultText(delNotes)
    : "(no notes.md delete toolResult)";

  check("A2-1a: write produced a toolResult entry", Boolean(writeRes));
  check(
    "A2-1b: write toolResult is isError (the fs write failed)",
    Boolean(writeRes?.message?.isError),
    wText.slice(0, 200),
  );
  check("A2-2a: delete of sub.md produced a toolResult entry", Boolean(delSub));
  // NOTE (observed on the installed pi runtime): a tool that RETURNS
  // isError: true (without throwing) is persisted with isError: false —
  // executePreparedToolCall hardcodes false unless execute throws, and no
  // extension hook overrides it here. The model-visible contract for a
  // refused delete is therefore the CONTENT text (checked below), which
  // is also what the unit tests pin. (Gate-blocked calls DO persist with
  // isError: true — see C1b, the immediate path.)
  check(
    "A2-2c: sub.md delete says 'Delete refused' (tracker never armed by the failed write)",
    sText.includes("Delete refused"),
    sText.slice(0, 200),
  );
  check(
    "A2-2d: sub.md delete is NOT the armed-tracker 'Already deleted' shape",
    !sText.includes("Already deleted"),
    sText.slice(0, 200),
  );
  check(
    "A2-3a: delete of notes.md produced a toolResult entry",
    Boolean(delNotes),
  );
  check(
    "A2-3c: notes.md delete says 'Delete refused'",
    nText.includes("Delete refused"),
    nText.slice(0, 200),
  );
  const notesAfter = readFileSync(join(run.projectCwd, "notes.md"));
  check(
    "A2-3d: notes.md bytes unchanged",
    notesAfter.equals(run.before["notes.md"]),
  );

  if (!writeRes || !delSub || !delNotes) diagnostics(run);
  rmSync(run.tmpRoot, { recursive: true, force: true });
}

/** @param {ScenarioRun} run */
function diagnostics(run) {
  console.error(
    "  diagnostic — last 6 session entries:\n" +
      run.entries
        .slice(-6)
        .map(
          (e) =>
            `  ${e?.type} ${e?.message?.role ?? ""} ${JSON.stringify(e?.message?.content ?? e?.message?.toolName ?? "").slice(0, 220)}`,
        )
        .join("\n"),
  );
  console.error("  diagnostic — child stderr tail:\n" + run.stderrTail);
}

// ── Scenario B: positive control — a successful write IS deletable (C4) ──
async function scenarioB() {
  console.log(
    "\nScenario B (positive control): write scratch.md → delete scratch.md",
  );
  const run = await runScenario({
    name: "positive",
    ops: [
      {
        callId: "call-write-b",
        tool: "write",
        args: { path: "scratch.md", content: "temp scratch content" },
      },
      { callId: "call-delete-b", tool: "delete", args: { path: "scratch.md" } },
    ],
  });
  const trs = toolResults(run.entries);
  const writeRes = trs.find((t) => t.message?.toolName === "write");
  const deleteRes = trs.find((t) => t.message?.toolName === "delete");
  const wText = writeRes ? resultText(writeRes) : "(no write toolResult)";
  const dText = deleteRes ? resultText(deleteRes) : "(no delete toolResult)";

  check("C4a: write produced a toolResult entry", Boolean(writeRes));
  check(
    "C4b: write toolResult is NOT an error",
    writeRes ? !writeRes.message?.isError : false,
    wText.slice(0, 200),
  );
  check(
    "C4c: delete of the tracked file succeeded",
    deleteRes ? !deleteRes.message?.isError : false,
    dText.slice(0, 200),
  );
  check(
    "C4d: delete result says 'Successfully deleted'",
    dText.includes("Successfully deleted"),
    dText.slice(0, 200),
  );
  check(
    "C4e: scratch.md is gone from disk",
    !existsSync(join(run.projectCwd, "scratch.md")),
  );

  if (!writeRes || !deleteRes) diagnostics(run);
  rmSync(run.tmpRoot, { recursive: true, force: true });
}

// ── Scenario C: delete argument edges ─────────────────────────────────────
// Exercise the prepareArguments alias and the execute() missing-path refusal
// through the same real pi tool-call pipeline as the positive control.
async function scenarioC() {
  console.log(
    "\nScenario C: missing path refusal and file_path alias (tracked delete)",
  );
  const run = await runScenario({
    name: "arguments",
    ops: [
      {
        callId: "call-write-c",
        tool: "write",
        args: { path: "edge.md", content: "temporary edge-case content" },
      },
      {
        callId: "call-delete-missing-c",
        tool: "delete",
        args: {},
      },
      {
        callId: "call-delete-alias-c",
        tool: "delete",
        args: { file_path: "edge.md" },
      },
    ],
  });
  const trs = toolResults(run.entries);
  const missingPath = trs.find((t) =>
    resultText(t).includes("delete requires a path"),
  );
  const aliasedDelete = trs.find((t) =>
    resultText(t).includes("Successfully deleted"),
  );

  check(
    "C5a: delete without a path returns the execute() refusal",
    Boolean(missingPath),
  );
  check(
    "C5b: file_path alias deletes the tracked file",
    Boolean(aliasedDelete),
  );
  check(
    "C5c: aliased delete removed edge.md",
    !existsSync(join(run.projectCwd, "edge.md")),
  );

  if (!missingPath || !aliasedDelete) diagnostics(run);
  rmSync(run.tmpRoot, { recursive: true, force: true });
}

// ── main ──────────────────────────────────────────────────────────────────
async function main() {
  console.log(`session-delete-blocked-write-e2e (pi entry: ${PI_ENTRY})`);
  await scenarioA();
  await scenarioA2();
  await scenarioB();
  await scenarioC();
  console.log("");
  if (failures === 0) {
    console.log(
      "PASS: blocked/failed writes are never tracked (C1–C5 + A2 all green)",
    );
    process.exit(0);
  }
  console.error(`FAIL: ${failures} check(s) failed`);
  process.exit(1);
}

main().catch((e) => {
  console.error("FATAL:", e?.message ?? e);
  process.exit(1);
});
