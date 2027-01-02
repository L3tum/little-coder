#!/usr/bin/env node
/**
 * session-affinity-e2e.mjs
 *
 * WIRE-LEVEL pin for the session-affinity extension against the real, installed
 * pi runtime (same harness as tool-timeout-e2e.mjs / session-delete-blocked-write-e2e.mjs):
 * a scripted in-process OpenAI-compatible server answers each prompt with one
 * text turn, and we read the REQUEST HEADERS off the socket it actually received.
 *
 * Assertions (each run is a fresh pi process with its own scratch AGENT_DIR +
 * project cwd + mock server, so a fresh pi session id every time):
 *
 *   A  default ON — the model request carries `x-session-id`, it is IDENTICAL
 *      across two turns of the SAME session (one conversation stays pinned), and
 *      it EQUALS pi's own session id (the `id` of the session file's header
 *      entry) — i.e. the backend sees the very identity pi tracks.
 *   B  a SECOND fresh session gets a DIFFERENT x-session-id (so it really is the
 *      session, not a constant) and still equals its own pi id.
 *   C  LITTLE_CODER_SESSION_AFFINITY=off — NO session header reaches the wire.
 *   D  LITTLE_CODER_SESSION_ID_HEADERS=x-session-affinity — the header lands
 *      under that name instead, and `x-session-id` is absent.
 *
 * Hermetic: scratch dirs, 127.0.0.1 mock, LITTLE_CODER_MODELS_FILE points the
 * llama-cpp-provider at the mock (no dependency on the developer's config), no
 * network. Run: node scripts/session-affinity-e2e.mjs
 * Time: ~4×(READY_MS + one turn) — roughly a minute.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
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
const TURN_TIMEOUT_MS = Number(process.env.E2E_TURN_TIMEOUT_MS ?? 30000);

/**
 * @typedef {{ "x-session-id": string | string[] | null, "x-session-affinity": string | string[] | null }} ReceivedRequest
 * @typedef {object} RpcResponse
 * @property {number} [id]
 * @property {boolean} [success]
 * @property {any} [data]
 * @property {unknown} [error]
 */

let failures = 0;
/** @param {string} label @param {boolean} cond @param {string} [detail] */
function check(label, cond, detail = "") {
  if (cond) console.log(`  ok   - ${label}`);
  else {
    failures++;
    console.error(`  FAIL - ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

// ── Mock OpenAI-compatible streaming model (records request headers) ──────
function startMockModel() {
  /** @type {ReceivedRequest[]} */
  const received = []; // one entry per /chat/completions request
  const server = http.createServer((req, res) => {
    if (
      req.method !== "POST" ||
      !(req.url ?? "").includes("/chat/completions")
    ) {
      // /props (ctx probe) and anything else: 404, harmless.
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "n/a" } }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // Node lower-cases incoming header names.
      received.push({
        "x-session-id": req.headers["x-session-id"] ?? null,
        "x-session-affinity": req.headers["x-session-affinity"] ?? null,
      });
      const BASE = {
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "Qwen",
        id: "cmpl-e2e",
      };
      const chunks = [
        {
          ...BASE,
          choices: [
            { index: 0, delta: { role: "assistant", content: "done" } },
          ],
        },
        { ...BASE, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        {
          ...BASE,
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        },
      ];
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return { server, received };
}

// ── RPC client (newline-delimited JSON) ───────────────────────────────────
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
        child.stdin.write(
          JSON.stringify({ id, type: method, ...params }) + "\n",
        );
      });
    },
  };
}

/** pi's authoritative session id: the `id` of the session file's header entry
 *  (`{type:"session", …, id}`), also the suffix of the file name. */
/** @param {string | null | undefined} sessionFile @returns {string | null} */
function readPiSessionId(sessionFile) {
  if (!sessionFile) return null;
  try {
    for (const line of readFileSync(sessionFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e?.type === "session" && typeof e.id === "string") return e.id;
    }
  } catch {}
  return null;
}

/**
 * Boot one pi session against a fresh mock and send `prompts.length` prompts
 * (each completes before the next). Returns the headers the mock saw and pi's
 * own session id. `env` is merged over a hermetic base env.
 */
/**
 * @param {object} opts
 * @param {string} opts.label
 * @param {Record<string, string | undefined>} [opts.extraEnv]
 * @param {string[]} opts.prompts
 */
async function runSession({ label, extraEnv = {}, prompts }) {
  const tmpRoot = mkdtempSync(join(tmpdir(), "sa-e2e-"));
  const AGENT_DIR = join(tmpRoot, "agent");
  const projectCwd = join(tmpRoot, "project");
  mkdirSync(AGENT_DIR, { recursive: true });
  mkdirSync(projectCwd, { recursive: true });

  const mock = await startMockModel();
  await /** @type {Promise<void>} */ (
    new Promise((r) => mock.server.listen(0, "127.0.0.1", () => r()))
  );
  const address = mock.server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock model server did not bind a TCP port");
  }
  const port = address.port;

  // Self-contained provider catalog → llama-cpp-provider registers
  // llamacpp/Qwen pointed at the mock (never touches the developer's file).
  const modelsFile = join(tmpRoot, "models.json");
  writeFileSync(
    modelsFile,
    JSON.stringify({
      providers: {
        llamacpp: {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "TEST",
          models: [
            {
              id: "Qwen",
              name: "Qwen",
              reasoning: false,
              input: ["text"],
              contextWindow: 8192,
              maxTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );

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
      ext("session-affinity"),
    ],
    {
      cwd: projectCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: AGENT_DIR,
        LITTLE_CODER_MODELS_FILE: modelsFile,
        LITTLE_CODER_NO_CTX_PROBE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        // Neutralize any ambient affinity config from the developer's shell so
        // the "default ON" runs are actually testing the built-in default.
        LITTLE_CODER_SESSION_AFFINITY: undefined,
        LITTLE_CODER_SESSION_ID_HEADERS: undefined,
        ...extraEnv,
      },
    },
  );
  child.stderr.on(
    "data",
    (d) => (stderrTail = (stderrTail + d.toString()).slice(-4000)),
  );
  const rpc = rpcClient(child);

  let piSessionId = null;
  try {
    await sleep(READY_MS);
    for (const message of prompts) {
      const before = mock.received.length;
      const res = await rpc.request("prompt", { message });
      if (!res || res.success === false) {
        throw new Error(
          `${label}: prompt preflight failed: ${JSON.stringify(res)}`,
        );
      }
      const deadline = Date.now() + TURN_TIMEOUT_MS;
      let state = null;
      while (Date.now() < deadline) {
        state = await rpc.request("get_state");
        const s = state?.data ?? state;
        if (s?.isStreaming === false && mock.received.length > before) break;
        await sleep(200);
      }
      piSessionId = readPiSessionId(state?.data?.sessionFile);
    }
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
    mock.server.close();
    // Keep a beat for the OS to reap, then nuke the scratch tree.
    await sleep(100);
    rmSync(tmpRoot, { recursive: true, force: true });
  }
  return { received: mock.received, piSessionId, stderrTail };
}

async function main() {
  console.log(`session-affinity-e2e (pi entry: ${PI_ENTRY})`);

  // ── A: default ON, one session, two turns ───────────────────────────────
  const A = await runSession({
    label: "A",
    prompts: ["reply with the single word: done", "again: done"],
  });
  check(
    "A0: two model requests reached the mock",
    A.received.length >= 2,
    `got ${A.received.length}; stderr=${A.stderrTail.slice(-300)}`,
  );
  check(
    "A1: every request carries a non-empty x-session-id",
    A.received.length >= 2 &&
      A.received.every(
        (r) =>
          typeof r["x-session-id"] === "string" && r["x-session-id"] !== "",
      ),
    JSON.stringify(A.received),
  );
  const aIds = [...new Set(A.received.map((r) => r["x-session-id"]))];
  check(
    "A2: the SAME session sends the SAME x-session-id on every turn",
    aIds.length === 1,
    JSON.stringify(aIds),
  );
  check(
    "A3: that id equals pi's OWN session id (backend sees pi's identity)",
    Boolean(A.piSessionId) && aIds[0] === A.piSessionId,
    `header=${aIds[0]} pi=${A.piSessionId}`,
  );

  // ── B: a second fresh session → different id, still its own ─────────────
  const B = await runSession({ label: "B", prompts: ["reply with: done"] });
  const bId = B.received[0]?.["x-session-id"] ?? null;
  check(
    "B1: a fresh session sends its own non-empty x-session-id",
    typeof bId === "string" && bId !== "",
    JSON.stringify(B.received),
  );
  check(
    "B2: it differs from session A's id (per-session, not a constant)",
    Boolean(bId) && bId !== aIds[0],
    `A=${aIds[0]} B=${bId}`,
  );
  check(
    "B3: it equals session B's own pi session id",
    Boolean(B.piSessionId) && bId === B.piSessionId,
    `header=${bId} pi=${B.piSessionId}`,
  );

  // ── C: kill switch → no header on the wire ──────────────────────────────
  const C = await runSession({
    label: "C",
    extraEnv: { LITTLE_CODER_SESSION_AFFINITY: "off" },
    prompts: ["reply with: done"],
  });
  check(
    "C0: the mock still received the request",
    C.received.length >= 1,
    `got ${C.received.length}`,
  );
  check(
    "C1: LITTLE_CODER_SESSION_AFFINITY=off sends NO session header",
    C.received.every((r) => r["x-session-id"] === null),
    JSON.stringify(C.received),
  );

  // ── D: header-list override → different name ────────────────────────────
  const D = await runSession({
    label: "D",
    extraEnv: { LITTLE_CODER_SESSION_ID_HEADERS: "x-session-affinity" },
    prompts: ["reply with: done"],
  });
  const d = D.received[0] ?? {};
  check(
    "D1: override lands under x-session-affinity, equal to pi's own id",
    d["x-session-affinity"] === D.piSessionId && Boolean(D.piSessionId),
    JSON.stringify(D.received) + ` pi=${D.piSessionId}`,
  );
  check(
    "D2: the default name is NOT sent when overridden",
    d["x-session-id"] === null,
    JSON.stringify(D.received),
  );

  console.log("");
  if (failures === 0) {
    console.log(
      "PASS: x-session-id reaches the wire, equals pi's session id, is per-session, respects the kill switch and the header-list override",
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
