#!/usr/bin/env node
/**
 * tool-timeout-e2e.mjs
 *
 * E2E pin for the tool-timeout extension's full chain against the real,
 * installed pi runtime (the same harness pattern as
 * session-delete-blocked-write-e2e.mjs):
 *
 *   The scripted model issues ONE bash call that backgrounds a long
 *   `sleep 30`, records its PID, and waits for it. The run is armed with
 *   LITTLE_CODER_TOOL_TIMEOUT_MINUTES=0.02 (1.2 s), so the tool-timeout
 *   extension's timer must fire while the call is in flight:
 *     timer → harnessIntervention + ctx.abort() → Agent.abort → the run's
 *     AbortController → the bash tool's signal handler → killProcessTree
 *     (SIGKILL on the shell's process group) → "Command aborted".
 *
 *   Assertions:
 *     T1: the model was called EXACTLY ONCE — the aborted run stopped the
 *         agent loop before the next model turn (a live second call would
 *         mean the abort never reached the loop);
 *     T2: the bash call persisted as a toolResult whose text carries the
 *         bash tool's "Command aborted" status;
 *     T3: the run ended idle (isStreaming false) — no hang;
 *     T4: the backgrounded `sleep` (a GRANDCHILD of the pi process, in the
 *         shell's process group) is DEAD — the process tree really was
 *         killed, not just the wrapper;
 *     T5: the user-facing intervention line was emitted on the child's
 *         stdout ("harness intervention: … tool-call timeout …").
 *
 * Design notes:
 *   - Mock model = the same in-process OpenAI-compatible SSE server
 *     (content-addressed turn table); request 0 (no tool-call ids in the
 *     body) answers with the single bash call; any later request would
 *     answer with a text turn — and is itself a T1 failure, so the
 *     fallback never desyncs the run.
 *   - Hermetic: scratch AGENT_DIR (PI_CODING_AGENT_DIR), scratch project
 *     cwd (no project-level .pi/extensions auto-discovered), 127.0.0.1
 *     mock, no network.
 *   - Runs in CI (.github/workflows/test.yml, "Run tool-timeout E2E") and
 *     locally via `npm run test:e2e:tool-timeout`; like the other
 *     spawn-a-child E2Es it is NOT part of the `test:all` one-shot.
 *
 * Run:  node scripts/tool-timeout-e2e.mjs
 * Time: ~15–30 s typical (READY_MS + the 1.2 s limit + settle poll).
 */
import { spawn } from "node:child_process";
import http from "node:http";
import {
  mkdtempSync,
  mkdirSync,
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
const RUN_TIMEOUT_MS = Number(process.env.E2E_RUN_TIMEOUT_MS ?? 45000);
/** Per-call tool timeout for the child, in MINUTES (0.02 = 1.2 s). */
const TIMEOUT_MINUTES = process.env.E2E_TIMEOUT_MINUTES ?? "0.02";
const SLEEP_SECS = 30;

/**
 * @typedef {object} SessionMessage
 * @property {string} [role]
 * @property {string} [toolName]
 * @property {Array<{ text?: unknown }>} [content]
 * @typedef {object} SessionEntry
 * @property {string} [type]
 * @property {SessionMessage} [message]
 * @typedef {object} RpcResponse
 * @property {number} [id]
 * @property {boolean} [success]
 * @property {any} [data]
 * @property {unknown} [error]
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
 * Single-turn table: request 0 (body contains no tool-call ids) answers
 * with THE bash call; any later request (contains "call-sleep-e2e")
 * answers with a text turn — a live second call is itself a T1 failure.
 */
/** @param {string} callId */
async function startMockModel(callId) {
  let requestCount = 0;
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
      requestCount++;
      const chunks = body.includes(callId)
        ? textTurn("cmpl-e2e", "done")
        : [
            roleChunk("cmpl-e2e"),
            toolCallChunk("cmpl-e2e", callId, "bash", {
              command: `sleep ${SLEEP_SECS} > /dev/null 2>&1 & echo $! > ./sleep.pid; wait $!`,
            }),
            finishChunk("cmpl-e2e", "tool_calls"),
            usageChunk("cmpl-e2e"),
          ];
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      for (const chunk of chunks)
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
  return { server, port: address.port, count: () => requestCount };
}

// ── RPC client (newline-delimited JSON, same as the other E2E scripts) ───
/**
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child
 * @param {(text: string) => void} [onAnyLine]
 */
function rpcClient(child, onAnyLine) {
  let buf = "";
  let seq = 0;
  /** @type {Map<number, (response: RpcResponse) => void>} */
  const pending = new Map();
  child.stdout.on("data", (d) => {
    const text = d.toString();
    onAnyLine?.(text);
    buf += text;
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
        child.stdin.write(
          JSON.stringify({ id, type: method, ...params }) + "\n",
        );
      });
    },
  };
}

// ── The scenario ──────────────────────────────────────────────────────────
async function main() {
  console.log(
    `tool-timeout-e2e (pi entry: ${PI_ENTRY}, limit ${TIMEOUT_MINUTES} min)`,
  );
  const tmpRoot = mkdtempSync(join(tmpdir(), "ttmo-e2e-"));
  const AGENT_DIR = join(tmpRoot, "agent");
  const projectCwd = join(tmpRoot, "project");
  mkdirSync(AGENT_DIR, { recursive: true });
  mkdirSync(projectCwd, { recursive: true });

  const CALL_ID = "call-sleep-e2e";
  const mock = await startMockModel(CALL_ID);

  let stderrTail = "";
  let stdoutTail = "";
  let sawIntervention = false;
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
      ext("tool-timeout"),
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
        LITTLE_CODER_TOOL_TIMEOUT_MINUTES: TIMEOUT_MINUTES,
      },
    },
  );
  child.stderr.on(
    "data",
    (d) => (stderrTail = (stderrTail + d.toString()).slice(-4000)),
  );
  const rpc = rpcClient(child, (text) => {
    stdoutTail = (stdoutTail + text).slice(-8000);
    if (text.includes("harness intervention")) sawIntervention = true;
  });

  try {
    // Let the child load extensions + register the model before prompting.
    await sleep(READY_MS);
    const promptRes = await rpc.request("prompt", {
      message:
        "Run the bash command from your plan. When it finishes, say exactly: done.",
    });
    if (!promptRes || promptRes.success === false) {
      throw new Error(
        `prompt preflight failed: ${JSON.stringify(promptRes ?? null)}`,
      );
    }

    // The 1.2 s limit fires while `sleep` is in flight → the run aborts
    // and goes idle with: user + assistant(toolCall) + toolResult.
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    let state = null;
    while (Date.now() < deadline) {
      state = await rpc.request("get_state");
      if (state?.success === false) break;
      const s = state?.data ?? state;
      if (s?.isStreaming === false && (s?.messageCount ?? 0) >= 3) break;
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
    const trs = entries.filter((e) => e?.message?.role === "toolResult");
    const bashRes = trs.find((t) => t.message?.toolName === "bash");
    const bashText = bashRes
      ? (bashRes.message?.content ?? []).map((c) => c?.text ?? "").join("\n")
      : "";

    const s = state?.data ?? state;

    check(
      "T1: the model was called exactly once (the abort stopped the loop)",
      mock.count() === 1,
      `model requests: ${mock.count()}`,
    );
    check("T2a: the bash call persisted as a toolResult", Boolean(bashRes));
    check(
      "T2b: the toolResult carries the bash tool's 'Command aborted' status",
      bashText.includes("Command aborted"),
      bashText.slice(0, 200),
    );
    check(
      "T3: the run ended idle (no hang)",
      s?.isStreaming === false,
      `isStreaming=${s?.isStreaming} messageCount=${s?.messageCount}`,
    );
    check(
      "T5: the intervention line was emitted on the child's stdout",
      sawIntervention,
      `stdout tail: ${stdoutTail.slice(-400)}`,
    );

    // T4: the backgrounded sleep (a grandchild, in the shell's process
    // group) must be dead. Give the process table a beat to update.
    await sleep(500);
    const pidFile = join(projectCwd, "sleep.pid");
    if (!existsSync(pidFile)) {
      check(
        "T4: the backgrounded sleep process was killed",
        false,
        "sleep.pid was never written",
      );
    } else {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      let alive = false;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (e) {
          alive = e?.code === "EPERM"; // exists but not ours
        }
      }
      check(
        `T4: the backgrounded sleep (pid ${pid}) is dead — process tree killed`,
        !alive,
        alive ? "sleep is still running" : "",
      );
    }

    if (!bashRes || !sawIntervention) {
      console.error(
        "  diagnostic — last 6 session entries:\n" +
          entries
            .slice(-6)
            .map(
              (e) =>
                `  ${e?.type} ${e?.message?.role ?? ""} ${JSON.stringify(e?.message?.content ?? e?.message?.toolName ?? "").slice(0, 220)}`,
            )
            .join("\n"),
      );
      console.error("  diagnostic — child stderr tail:\n" + stderrTail);
    }
  } finally {
    // Belt and suspenders: if anything leaked, kill the tree.
    try {
      const pidFile = join(projectCwd, "sleep.pid");
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      }
    } catch {}
    try {
      child.kill("SIGKILL");
    } catch {}
    mock.server.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log("");
  if (failures === 0) {
    console.log(
      "PASS: tool-timeout aborted the run and killed the hung call's process tree (T1–T5)",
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
