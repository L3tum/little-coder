import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createHash, pbkdf2Sync } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  createServer,
  createServer as realCreateServer,
  request as httpRequest,
} from "node:http";
import {
  buildFleetSnapshot,
  createSseRegistry,
  sanitizeErrorMessage,
  startWebUiServer,
  DEFAULT_FLEET_POLL_MS,
} from "./server.mjs";
import { webUiStatePath } from "../_shared/webui-state.mjs";
import {
  REDACTED_PROJECT_AGENT_DESCRIPTION,
  areProjectAgentsTrusted,
  discoverAgentCatalog,
  projectAgentsDirFor,
  readSettings,
  redactProjectAgents,
} from "../subagent/api.ts";

const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevWebUiPort = process.env.WEBUI_PORT;

function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-webui-server-${name}-`));
  tmpRoots.push(p);
  return p;
}

function writeState(doc: Record<string, unknown>): void {
  writeFileSync(webUiStatePath(), JSON.stringify(doc));
}

/**
 * Spawn a long-lived dummy process and wait until it is alive. Its pid is a
 * LIVE pid distinct from the test's own (owner) pid — used to stand in for a
 * non-owner attached TUI member so `send` ops are accepted (FIX 2 rejects
 * sends to the owner's own pid).
 */
const liveDummies: Array<() => void> = [];
async function spawnLiveDummy(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((r) => child.once("spawn", () => r()));
  liveDummies.push(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  return child.pid as number;
}

function sseRead(
  req: { on: (ev: string, cb: (...a: unknown[]) => void) => void },
  timeoutMs = 3000,
): Promise<string> {
  // Read until we have at least one complete SSE frame (double newline).
  return new Promise((resolve, reject) => {
    let data = "";
    const timer = setTimeout(
      () => reject(new Error(`SSE timeout; got: ${data.slice(0, 200)}`)),
      timeoutMs,
    );
    req.on("data", (chunk: Buffer) => {
      data += chunk;
      if (data.includes("event: ") && data.includes("\n\n")) {
        clearTimeout(timer);
        resolve(data);
      }
    });
    req.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    req.on("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sseReadEvent(
  req: { on: (ev: string, cb: (...a: unknown[]) => void) => void },
  eventName: string,
  timeoutMs = 3000,
): Promise<string> {
  // Read until a complete frame for `eventName` (event: <name> … \n\n).
  return new Promise((resolve, reject) => {
    let data = "";
    const timer = setTimeout(
      () =>
        reject(
          new Error(`SSE ${eventName} timeout; got: ${data.slice(0, 300)}`),
        ),
      timeoutMs,
    );
    req.on("data", (chunk: Buffer) => {
      data += chunk;
      const idx = data.indexOf(`event: ${eventName}`);
      if (idx >= 0 && data.slice(idx).includes("\n\n")) {
        clearTimeout(timer);
        resolve(data.slice(idx));
      }
    });
    req.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    req.on("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sseReadTimeout(
  req: { on: (ev: string, cb: (...a: unknown[]) => void) => void },
  timeoutMs: number,
): Promise<string> {
  // Collect whatever arrives within timeoutMs (resolves on timeout too).
  return new Promise((resolve) => {
    let data = "";
    const timer = setTimeout(() => {
      clearTimeout(timer);
      resolve(data);
    }, timeoutMs);
    req.on("data", (chunk: Buffer) => {
      data += chunk;
    });
    req.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    req.on("error", () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function sseConnect(
  port: number,
  onConnected: (res: {
    statusMessage?: string;
    statusCode?: number;
    on: (ev: string, cb: (...a: unknown[]) => void) => void;
    destroy: () => void;
  }) => void,
): void {
  const req = httpRequest(
    {
      host: "127.0.0.1",
      port,
      path: "/events",
      headers: { Accept: "text/event-stream" },
    },
    (res) => {
      onConnected(res);
    },
  );
  req.on("error", () => {
    /* test asserts via the connected cb */
  });
  req.end();
}

async function getJson(url: string) {
  const res = await fetch(url);
  return { status: res.status, body: await res.json() };
}

/**
 * Raw-socket POST /api/ops so tests can control the exact headers (e.g.
 * `Origin`) without going through fetch.
 */
function postOpsRaw(
  port: number,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/api/ops",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => {
          data += c;
        });
        res.on("end", () => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

beforeEach(() => {
  process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
  // Hermeticity: every test binds an explicit port (0 or an injected
  // EADDRINUSE one) — an inherited WEBUI_PORT must not leak into the
  // default-port resolution.
  delete process.env.WEBUI_PORT;
});

afterEach(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevWebUiPort === undefined) delete process.env.WEBUI_PORT;
  else process.env.WEBUI_PORT = prevWebUiPort;
  while (liveDummies.length > 0) {
    liveDummies.pop()!();
  }
  while (tmpRoots.length > 0) {
    const p = tmpRoots.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

describe("startWebUiServer", () => {
  it("serves the static dashboard files", async () => {
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/html/);
      // L7: strict CSP on the HTML document (external scripts/styles only).
      // B1 anti-framing: a hostile local page must not be able to iframe
      // the loopback dashboard (fake password input over #authOverlay,
      // click-through onto real controls) → frame-ancestors 'none'.
      expect(res.headers.get("content-security-policy")).toContain(
        "default-src 'self'",
      );
      expect(res.headers.get("content-security-policy")).toContain(
        "script-src 'self'",
      );
      expect(res.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const html = await res.text();
      expect(html).toContain("little-coder fleet");
      expect(html).toContain("/app.js");
      // esc.js (module script) must load BEFORE app.js — app.js calls
      // window.esc in render callbacks and would break without it.
      expect(html.indexOf("/esc.js")).toBeGreaterThan(-1);
      expect(html.indexOf("/esc.js")).toBeLessThan(html.indexOf("/app.js"));

      const css = await fetch(`${base}/style.css`);
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toMatch(/text\/css/);

      const js = await fetch(`${base}/app.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toMatch(/javascript/);
      // Static assets carry the nosniff + referrer hardening headers.
      expect(js.headers.get("x-content-type-options")).toBe("nosniff");
      expect(js.headers.get("referrer-policy")).toBe("no-referrer");
      // …and the L7 strict CSP + B1 anti-framing pair (same as the document).
      expect(js.headers.get("content-security-policy")).toContain(
        "default-src 'self'",
      );
      expect(js.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(js.headers.get("x-frame-options")).toBe("DENY");
    } finally {
      handle.close();
    }
  });

  it("serves /health with the owner pid + ownership flag", async () => {
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: 4242,
    });
    const url = `http://127.0.0.1:${handle.port}/health`;
    try {
      // No state file → this process does not own the fleet.
      let { status, body } = await getJson(url);
      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, ownerPid: 4242, owner: false });
      // The state file's live owner pid is THIS process → owner: true.
      writeState({
        owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
        members: [],
      });
      ({ status, body } = await getJson(url));
      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, ownerPid: 4242, owner: true });
      // A DIFFERENT live owner pid → owner: false.
      const other = await spawnLiveDummy();
      writeState({
        owner: { pid: other, startedAt: 1, claimedAt: "t" },
        members: [],
      });
      ({ status, body } = await getJson(url));
      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, ownerPid: 4242, owner: false });
    } finally {
      handle.close();
    }
  });

  it("P4: strong ETag + no-cache; 304 on If-None-Match; 200 after change", async () => {
    const dir = mkTmp("etag");
    const file = join(dir, "index.html");
    writeFileSync(file, "<html>v1</html>");
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      staticDir: dir,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      // First GET: 200 with a strong opaque ETag + revalidate-via-ETag.
      const res1 = await fetch(`${base}/`);
      expect(res1.status).toBe(200);
      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^".*-\d+"$/); // "<mtimeMs>-<size>"
      expect(res1.headers.get("cache-control")).toBe("no-cache");
      expect(await res1.text()).toBe("<html>v1</html>");

      // Revalidate unchanged: 304 with NO body, same ETag.
      const res2 = await fetch(`${base}/`, {
        headers: { "If-None-Match": etag },
      });
      expect(res2.status).toBe(304);
      expect(res2.headers.get("etag")).toBe(etag);
      expect(res2.headers.get("cache-control")).toBe("no-cache");
      expect(await res2.text()).toBe("");

      // Change size (and thus mtime) → new entity → 200 with a full body.
      writeFileSync(file, "<html>v2-longer-content</html>");
      const res3 = await fetch(`${base}/`);
      expect(res3.status).toBe(200);
      const etag3 = res3.headers.get("etag");
      expect(etag3).not.toBe(etag);
      expect(res3.headers.get("cache-control")).toBe("no-cache");
      expect(await res3.text()).toBe("<html>v2-longer-content</html>");
    } finally {
      handle.close();
    }
  });

  it("rejects static traversal and unknown paths", async () => {
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      for (const p of [
        "/../package.json",
        "/nope.js",
        "/..%2f..%2fetc",
        "/favicon.ico",
      ]) {
        const res = await fetch(`http://127.0.0.1:${handle.port}${p}`);
        expect(res.status, p).toBe(404);
      }
      const post = await fetch(`http://127.0.0.1:${handle.port}/nope`, {
        method: "POST",
      });
      expect(post.status).toBe(404);
    } finally {
      handle.close();
    }
  });

  it("SSE: immediate fleet.update on connect, then fan-out on change", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 50 });
    try {
      let res!: {
        statusCode?: number;
        on: (ev: string, cb: (...a: unknown[]) => void) => void;
        destroy: () => void;
      };
      await new Promise<void>((resolve, reject) => {
        sseConnect(handle.port, (r) => {
          res = r;
          if (r.statusCode !== 200)
            reject(new Error(`bad status ${r.statusCode}`));
          else resolve();
        });
        setTimeout(() => reject(new Error("connect timeout")), 2000);
      });
      const first = await sseRead(res);
      expect(first).toContain("event: fleet.update");
      expect(first).toContain('"members":[]');

      // Change the state file → the poll loop must fan out a new frame.
      writeState({
        owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
        members: [
          {
            pid: process.pid,
            startedAt: 1,
            cwd: "/proj",
            mode: "tui",
            ops: [],
          },
        ],
      });
      const changed = await sseRead(res);
      expect(changed).toContain(`"pid":${process.pid}`);
      expect(changed).toContain("/proj");
      res.destroy();
    } finally {
      handle.close();
    }
  });

  it("POST /api/ops: tail/untail/send with live-member checks", async () => {
    const sessionFile = join(process.env.PI_CODING_AGENT_DIR!, "sess.jsonl");
    // A live, non-owner attached TUI member (the owner is process.pid; FIX 2
    // rejects `send` targeting the owner's own pid, so the send cases need a
    // distinct live member).
    const memberPid = await spawnLiveDummy();
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        {
          pid: memberPid,
          startedAt: 1,
          cwd: "/proj",
          mode: "tui",
          ops: [],
          sessionFile,
        },
      ],
    });
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: "message", id: "s1" }) + "\n",
    );
    const enqueued: Array<Record<string, unknown>> = [];
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      enqueueOp: async (pid, op) => {
        enqueued.push({ pid, ...op });
        return { ok: true };
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const post = async (body: unknown) => {
        const res = await fetch(`${base}/api/ops`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
      };
      // tail: live member with an existing session file → bounded history.
      const t1 = await post({ op: "tail", pid: memberPid });
      expect(t1.status).toBe(200);
      expect(t1.body.ok).toBe(true);
      expect(t1.body.ready).toBe(true);
      expect(t1.body.history).toEqual([{ type: "message", id: "s1" }]);
      expect(t1.body.historyLimit).toBe(200);
      expect(t1.body.tailed).toEqual([memberPid]);
      // re-POST tail is idempotent.
      const t1b = await post({ op: "tail", pid: memberPid });
      expect(t1b.body.tailed).toEqual([memberPid]);
      // untail.
      const u = await post({ op: "untail", pid: memberPid });
      expect(u.body).toEqual({ ok: true, tailed: [] });
      // tail on a non-live member → 400.
      const tBad = await post({ op: "tail", pid: 999999 });
      expect(tBad.status).toBe(400);
      expect(tBad.body.ok).toBe(false);
      const badPid = await post({ op: "tail", pid: "nope" });
      expect(badPid.status).toBe(400);

      // send: plain text enqueues for the member's ops poll.
      const s1 = await post({ op: "send", pid: memberPid, text: "hello" });
      expect(s1.status).toBe(200);
      expect(s1.body).toEqual({ ok: true });
      expect(enqueued).toEqual([{ pid: memberPid, op: "send", text: "hello" }]);
      // FIX 2: send to the owner's OWN pid is refused (prompted in terminal).
      const sSelf = await post({ op: "send", pid: process.pid, text: "hi" });
      expect(sSelf.status).toBe(400);
      expect(sSelf.body).toEqual({
        ok: false,
        error:
          "the owner's own session is prompted in its terminal — use the owner controls",
      });
      expect(enqueued.length).toBe(1);
      // deliverAs passthrough (validated), invalid values dropped.
      await post({
        op: "send",
        pid: memberPid,
        text: "steer me",
        deliverAs: "steer",
      });
      expect(enqueued[1]).toEqual({
        pid: memberPid,
        op: "send",
        text: "steer me",
        deliverAs: "steer",
      });
      await post({
        op: "send",
        pid: memberPid,
        text: "bogus",
        deliverAs: "nope",
      });
      expect(enqueued[2]).toEqual({
        pid: memberPid,
        op: "send",
        text: "bogus",
      });
      // Rule 6, defense-in-depth: slash text is refused unconditionally
      // (the former client-supplied forceLiteral bypass is dead).
      const slash = await post({
        op: "send",
        pid: memberPid,
        text: "/model x",
      });
      expect(slash.status).toBe(400);
      expect(slash.body.error).toMatch(/slash commands/);
      expect(enqueued.length).toBe(3);
      const literal = await post({
        op: "send",
        pid: memberPid,
        text: "/x",
        forceLiteral: true,
      });
      expect(literal.status).toBe(400);
      expect(literal.body.error).toMatch(/slash commands/);
      expect(enqueued.length).toBe(3);
      // send to a non-live member → 400.
      const sBad = await post({ op: "send", pid: 999999, text: "x" });
      expect(sBad.status).toBe(400);
      // bad text → 400.
      const sEmpty = await post({ op: "send", pid: memberPid, text: "" });
      expect(sEmpty.status).toBe(400);
      // enqueue failure surfaces as 400.
      const failHandle = await startWebUiServer({
        port: 0,
        pollMs: 60_000,
        enqueueOp: async () => ({
          ok: false,
          error: "member not found or dead",
        }),
      });
      try {
        const sFail = await fetch(
          `http://127.0.0.1:${failHandle.port}/api/ops`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ op: "send", pid: memberPid, text: "x" }),
          },
        );
        expect(sFail.status).toBe(400);
        const sFailBody = (await sFail.json()) as { error?: string };
        expect(sFailBody.error).toBe("member not found or dead");
      } finally {
        failHandle.close();
      }
      // abort/compact: enqueued to the member's ops queue (applied by that
      // member's index.ts on its own retained ctx).
      const ab = await post({ op: "abort", pid: memberPid });
      expect(ab.status).toBe(200);
      expect(ab.body).toEqual({ ok: true });
      expect(enqueued).toEqual(
        expect.arrayContaining([{ pid: memberPid, op: "abort" }]),
      );
      const co = await post({ op: "compact", pid: memberPid });
      expect(co.status).toBe(200);
      expect(enqueued).toEqual(
        expect.arrayContaining([{ pid: memberPid, op: "compact" }]),
      );
      const abDead = await post({ op: "abort", pid: 999999 });
      expect(abDead.status).toBe(400);

      // unknown ops still refused.
      const bad = await post({ op: "bogus_op", pid: memberPid });
      expect(bad.status).toBe(400);
      expect(bad.body.ok).toBe(false);
      const badJson = await fetch(`${base}/api/ops`, {
        method: "POST",
        body: "{nope",
      });
      expect(badJson.status).toBe(400);
    } finally {
      handle.close();
    }
  });

  it("tail: a late re-attach after member close replays the frozen session file", async () => {
    const sessionFile = join(
      process.env.PI_CODING_AGENT_DIR!,
      "sess-dead.jsonl",
    );
    const memberPid = await spawnLiveDummy();
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        {
          pid: memberPid,
          startedAt: 1,
          cwd: "/proj",
          mode: "tui",
          ops: [],
          sessionFile,
        },
      ],
    });
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "message", id: "d1" }),
        JSON.stringify({ type: "message", id: "d2" }),
      ].join("\n") + "\n",
    );
    const handle = await startWebUiServer({ port: 0, pollMs: 50 });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const post = async (body: unknown) => {
        const res = await fetch(`${base}/api/ops`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
      };
      // Attach while live: bounded history + a live tailer.
      const t1 = await post({ op: "tail", pid: memberPid });
      expect(t1.status).toBe(200);
      expect(t1.body.ok).toBe(true);
      expect(t1.body.history).toEqual([
        { type: "message", id: "d1" },
        { type: "message", id: "d2" },
      ]);
      expect(t1.body.tailed).toEqual([memberPid]);
      // The member dies (its entry lingers in the RAW state file until
      // dead-pid reaping). Wait until the live snapshot drops it, then let
      // the server's SNAPSHOT_FRESH_MS (250 ms) freshness cache expire so
      // the next ops request rebuilds a FRESH snapshot (a stale one would
      // still show the member as live and take the live-tail path).
      process.kill(memberPid, "SIGKILL");
      const start = Date.now();
      while (
        (await buildFleetSnapshot()).members.some((m) => m.pid === memberPid)
      ) {
        if (Date.now() - start > 5000) throw new Error("member not reaped");
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 300));
      // Late re-attach: 200 with the transcript REPLAYED from the frozen
      // file (bounded to the last ≤512 KB window / last 200 entries) —
      // no live tailer is started for the dead pid.
      const t2 = await post({ op: "tail", pid: memberPid });
      expect(t2.status).toBe(200);
      expect(t2.body.ok).toBe(true);
      expect(t2.body.ready).toBe(true);
      expect(t2.body.history).toEqual([
        { type: "message", id: "d1" },
        { type: "message", id: "d2" },
      ]);
      expect(t2.body.historyLimit).toBe(200);
      expect(t2.body.tailed).toEqual([]);
      // A pid with NO raw entry at all is still a 400.
      const t3 = await post({ op: "tail", pid: 999999 });
      expect(t3.status).toBe(400);
      expect(t3.body.ok).toBe(false);
    } finally {
      handle.close();
    }
  });

  it("tail: late re-attach on a >512 KB session file replays only the bounded window", async () => {
    const sessionFile = join(
      process.env.PI_CODING_AGENT_DIR!,
      "sess-dead-big.jsonl",
    );
    const memberPid = await spawnLiveDummy();
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        {
          pid: memberPid,
          startedAt: 1,
          cwd: "/proj",
          mode: "tui",
          ops: [],
          sessionFile,
        },
      ],
    });
    // ~600 KB of JSONL lines (> TAIL_REPLAY_BYTES = 512 KB) with unique
    // ids, so the READ WINDOW can be verified: if the replay read the
    // whole file, entry d1 would be reachable; with the bound, the oldest
    // lines are outside the window.
    const lines: string[] = [];
    for (let i = 1; i <= 600; i++) {
      lines.push(
        JSON.stringify({ type: "message", id: `d${i}`, pad: "x".repeat(1000) }),
      );
    }
    writeFileSync(sessionFile, lines.join("\n") + "\n");
    const handle = await startWebUiServer({ port: 0, pollMs: 50 });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const post = async (body: unknown) => {
        const res = await fetch(`${base}/api/ops`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
      };
      // Live attach: bounded history, last entry d600.
      const t1 = await post({ op: "tail", pid: memberPid });
      expect(t1.status).toBe(200);
      expect(t1.body.history).toHaveLength(200);
      expect(t1.body.history[199].id).toBe("d600");
      // The member dies; wait until the live snapshot drops it, then let
      // the server's snapshot freshness cache expire (same flow as the
      // 2-line replay test).
      process.kill(memberPid, "SIGKILL");
      const start = Date.now();
      while (
        (await buildFleetSnapshot()).members.some((m) => m.pid === memberPid)
      ) {
        if (Date.now() - start > 5000) throw new Error("member not reaped");
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 300));
      // Late re-attach: the replay reads only the last ≤512 KB, so for a
      // 600 KB file the window STARTS WELL AFTER line 1 — the oldest ids
      // are unreachable even though the transcript is "complete" on disk.
      const t2 = await post({ op: "tail", pid: memberPid });
      expect(t2.status).toBe(200);
      expect(t2.body.history).toHaveLength(200);
      expect(t2.body.history[199].id).toBe("d600");
      const firstNum = Number(String(t2.body.history[0].id).slice(1));
      expect(firstNum).toBeGreaterThan(400);
      expect(t2.body.tailed).toEqual([]); // no live tailer for a dead pid
    } finally {
      handle.close();
    }
  });

  it("SSE: tail streams live session entries; untail stops them", async () => {
    const sessionFile = join(process.env.PI_CODING_AGENT_DIR!, "live.jsonl");
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        {
          pid: process.pid,
          startedAt: 1,
          cwd: "/proj",
          mode: "tui",
          ops: [],
          sessionFile,
        },
      ],
    });
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: "message", id: "a1" }) + "\n",
    );
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 40,
      tailPollMs: 40,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      let res!: {
        statusCode?: number;
        on: (ev: string, cb: (...a: unknown[]) => void) => void;
        destroy: () => void;
      };
      await new Promise<void>((resolve, reject) => {
        sseConnect(handle.port, (r) => {
          res = r;
          if (r.statusCode !== 200)
            reject(new Error(`bad status ${r.statusCode}`));
          else resolve();
        });
        setTimeout(() => reject(new Error("connect timeout")), 2000);
      });
      // Skip the initial fleet.update frame.
      await sseRead(res);
      const tailRes = await fetch(`${base}/api/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "tail", pid: process.pid }),
      });
      expect(tailRes.status).toBe(200);
      expect(((await tailRes.json()) as { ready: boolean }).ready).toBe(true);

      // Append a complete line → the SSE client must receive it as `entry`.
      appendFileSync(
        sessionFile,
        JSON.stringify({ type: "message", id: "a2" }) + "\n",
      );
      const frame = await sseReadEvent(res, "entry", 3000);
      expect(frame).toContain('"id":"a2"');
      expect(frame).toContain(`\"pid\":${process.pid}`);

      // untail → further appends are NOT streamed.
      const un = await fetch(`${base}/api/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "untail", pid: process.pid }),
      });
      expect((await un.json()) as { tailed: number[] }).toEqual({
        ok: true,
        tailed: [],
      });
      appendFileSync(
        sessionFile,
        JSON.stringify({ type: "message", id: "a3" }) + "\n",
      );
      await new Promise((r) => setTimeout(r, 300)); // enough poll passes
      // No new `entry` frame arrived: the next data must still be the a2
      // frame's tail or silence — read with a short timeout to prove it.
      const silence = await sseReadTimeout(res, 300);
      expect(silence.includes('"id":"a3"')).toBe(false);
      res.destroy();
    } finally {
      handle.close();
    }
  });

  it("SSE: a re-POST tail (re-attach) reuses the running tailer — no duplicate stream", async () => {
    const sessionFile = join(
      process.env.PI_CODING_AGENT_DIR!,
      "sess-reattach.jsonl",
    );
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        {
          pid: process.pid,
          startedAt: 1,
          cwd: "/proj",
          mode: "tui",
          ops: [],
          sessionFile,
        },
      ],
    });
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: "message", id: "r1" }) + "\n",
    );
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 40,
      tailPollMs: 40,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      let res!: {
        statusCode?: number;
        on: (ev: string, cb: (...a: unknown[]) => void) => void;
        destroy: () => void;
      };
      await new Promise<void>((resolve, reject) => {
        sseConnect(handle.port, (r) => {
          res = r;
          if (r.statusCode !== 200)
            reject(new Error(`bad status ${r.statusCode}`));
          else resolve();
        });
        setTimeout(() => reject(new Error("connect timeout")), 2000);
      });
      // Skip the initial fleet.update frame.
      await sseRead(res);
      const postTail = () =>
        fetch(`${base}/api/ops`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op: "tail", pid: process.pid }),
        });
      // First attach starts the tailer.
      const t1 = await postTail();
      expect(t1.status).toBe(200);
      // Re-attach (e.g. browser reconnect after failover): same pid and
      // member — the RUNNING tailer must be reused, never a second one
      // (two tailers on one file would double-emit every entry).
      const t2 = await postTail();
      expect(t2.status).toBe(200);
      const b2 = (await t2.json()) as {
        history: Array<Record<string, unknown>>;
        tailed: number[];
      };
      expect(b2.tailed).toEqual([process.pid]);
      // The re-attach reply carries the same bounded history (no reset).
      expect(b2.history).toEqual([{ type: "message", id: "r1" }]);
      // Append → the entry arrives EXACTLY ONCE.
      appendFileSync(
        sessionFile,
        JSON.stringify({ type: "message", id: "r2" }) + "\n",
      );
      const frame = await sseReadEvent(res, "entry", 3000);
      expect(frame).toContain('"id":"r2"');
      // No second r2 frame from a duplicate tailer: the next read (several
      // poll passes of tailPollMs=40) must not contain it again.
      const silence = await sseReadTimeout(res, 400);
      expect(silence.includes('"id":"r2"')).toBe(false);
      res.destroy();
    } finally {
      handle.close();
    }
  });

  it("rejects the start promise on EADDRINUSE (injectable createServer)", async () => {
    // A "createServer" that emits EADDRINUSE right after listen starts —
    // the caller (index.ts) must treat this as "not claiming".
    const fake = (_handler: (req: unknown, res: unknown) => void) => {
      const ee = new EventEmitter();
      ee.listen = (_port: unknown, _host: unknown, _cb: unknown) => {
        setImmediate(() => {
          const err = Object.assign(new Error("listen EADDRINUSE"), {
            code: "EADDRINUSE",
          });
          ee.emit("error", err);
        });
      };
      ee.close = () => {};
      return ee as unknown as ReturnType<typeof createServer>;
    };
    await expect(
      startWebUiServer({
        port: 15151,
        pollMs: 60_000,
        createServer: fake as unknown as typeof createServer,
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("buildFleetSnapshot merges slotHeld + slotDegraded from the concurrency file", async () => {
    const concPath = join(
      process.env.PI_CODING_AGENT_DIR!,
      "little-coder-concurrency.json",
    );
    writeState({
      owner: null,
      members: [
        {
          pid: process.pid,
          startedAt: 1,
          cwd: "/a",
          mode: "tui",
          ops: [],
        },
        // Subagent passthrough: the snapshot carries the
        // grouping fields verbatim so the UI can nest the subagent under
        // its parent's screen. (LIVE pid — the snapshot filters dead pids.)
        {
          pid: await spawnLiveDummy(),
          startedAt: 1,
          cwd: "/b",
          mode: "print",
          subagent: true,
          parentPid: process.pid,
          ops: [],
        },
      ],
    });
    let snap = await buildFleetSnapshot();
    expect(snap.members[0].slotHeld).toBe(false);
    const sub = snap.members.find((m) => m.subagent === true);
    expect(sub?.subagent).toBe(true);
    expect(sub?.parentPid).toBe(process.pid);
    expect(sub?.mode).toBe("print");
    writeFileSync(
      concPath,
      JSON.stringify({
        slots: [
          {
            pid: process.pid,
            acquiredAt: Date.now(),
            sessionId: "s",
            model: "m",
            bytes: 1,
          },
        ],
      }),
    );
    snap = await buildFleetSnapshot();
    expect(snap.members[0].slotHeld).toBe(true);
    // A dead slot pid never marks a member as running.
    writeFileSync(
      concPath,
      JSON.stringify({ slots: [{ pid: 99999999, acquiredAt: 1 }] }),
    );
    snap = await buildFleetSnapshot();
    expect(snap.members[0].slotHeld).toBe(false);
    // slotDegraded: a LIVE degraded pid is flagged "uncounted"…
    writeFileSync(
      concPath,
      JSON.stringify({
        slots: [],
        degraded: [{ pid: process.pid, at: 1, reason: "queue-timeout" }],
      }),
    );
    snap = await buildFleetSnapshot();
    expect(snap.members[0].slotHeld).toBe(false);
    expect(snap.members[0].slotDegraded).toBe(true);
    // …but a DEAD degraded pid is not (degradedPids filters by liveness).
    writeFileSync(
      concPath,
      JSON.stringify({
        slots: [],
        degraded: [{ pid: 99999999, at: 1, reason: "queue-timeout" }],
      }),
    );
    snap = await buildFleetSnapshot();
    expect(snap.members[0].slotDegraded).toBe(false);
    // Independence of the two flags: a member can hold a slot AND be
    // degraded at the same time (the subagent-degrade-while-parent-holds-
    // a-slot case) — both must be true, so the UI can show running PLUS
    // the uncounted secondary marker.
    writeFileSync(
      concPath,
      JSON.stringify({
        slots: [{ pid: process.pid, acquiredAt: Date.now() }],
        degraded: [{ pid: process.pid, at: 1, reason: "queue-timeout" }],
      }),
    );
    snap = await buildFleetSnapshot();
    expect(snap.members[0].slotHeld).toBe(true);
    expect(snap.members[0].slotDegraded).toBe(true);
  });
});

describe("same-origin guard (CSRF) + hardening", () => {
  function memberState(mode: "tui" | "web-rpc", memberPid = process.pid) {
    return {
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [{ pid: memberPid, startedAt: 1, cwd: "/proj", mode, ops: [] }],
    };
  }

  it("POST /api/ops: rejects foreign/null Origin before any op runs", async () => {
    const memberPid = await spawnLiveDummy();
    writeState(memberState("tui", memberPid));
    const enqueued: Array<Record<string, unknown>> = [];
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      enqueueOp: async (pid, op) => {
        enqueued.push({ pid, ...op });
        return { ok: true };
      },
    });
    try {
      // (a) evil origin → 403 AND the op's side effect did not happen.
      const evil = await postOpsRaw(
        handle.port,
        { op: "send", pid: memberPid, text: "hi" },
        { Origin: "http://evil.example" },
      );
      expect(evil.status).toBe(403);
      expect(evil.body).toEqual({
        ok: false,
        error: "cross-origin requests are rejected",
      });
      expect(enqueued.length).toBe(0);
      // (d) Origin: null (e.g. sandboxed iframe / file page) → 403.
      const nullOrigin = await postOpsRaw(
        handle.port,
        { op: "send", pid: memberPid, text: "hi" },
        { Origin: "null" },
      );
      expect(nullOrigin.status).toBe(403);
      expect(enqueued.length).toBe(0);
      // (b) matching loopback origin → 200 as before.
      const ok = await postOpsRaw(
        handle.port,
        { op: "send", pid: memberPid, text: "hi" },
        { Origin: `http://127.0.0.1:${handle.port}` },
      );
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true });
      expect(enqueued.length).toBe(1);
      // (c) no Origin header (curl/tests) → 200 as before.
      const noOrigin = await postOpsRaw(handle.port, {
        op: "send",
        pid: memberPid,
        text: "bye",
      });
      expect(noOrigin.status).toBe(200);
      expect(enqueued.length).toBe(2);
      // A Referer from the matching origin (localhost form) is accepted.
      const viaRef = await postOpsRaw(
        handle.port,
        { op: "send", pid: memberPid, text: "via ref" },
        { Referer: `http://localhost:${handle.port}/` },
      );
      expect(viaRef.status).toBe(200);
      expect(enqueued.length).toBe(3);
    } finally {
      handle.close();
    }
  });

  it("GET /events: rejects foreign Origin, allows matching origin", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      const evil = await fetch(`http://127.0.0.1:${handle.port}/events`, {
        headers: { Origin: "http://evil.example" },
      });
      expect(evil.status).toBe(403);
      expect(evil.headers.get("content-type")).toMatch(/application\/json/);
      expect(await evil.json()).toEqual({
        ok: false,
        error: "cross-origin requests are rejected",
      });

      // Matching origin → 200 event-stream; read the first frame then abort.
      const ctrl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${handle.port}/events`, {
        headers: {
          Accept: "text/event-stream",
          Origin: `http://localhost:${handle.port}`,
        },
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
      // B1: the SSE stream carries the same anti-framing headers.
      expect(res.headers.get("content-security-policy")).toBe(
        "frame-ancestors 'none'",
      );
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      let data = "";
      const reader = res.body!.getReader();
      while (!data.includes("event: fleet.update")) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        data += Buffer.from(chunk.value).toString("utf-8");
      }
      ctrl.abort();
      await reader.cancel().catch(() => {});
    } finally {
      handle.close();
    }
  });

  it("rejects cross-origin reads of /api/*; non-browser clients unaffected", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      // The API is POST /api/ops only — GETs 404 — but a hostile page
      // must get 403 from the guard, not a chance to probe the API.
      for (const path of [
        "/api/fleet",
        "/api/sessions",
        "/api/children",
        "/api/owner",
        "/api/ops",
      ]) {
        const evil = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
          headers: { Origin: "http://evil.example" },
        });
        expect(evil.status).toBe(403);
        expect(await evil.json()).toEqual({
          ok: false,
          error: "cross-origin requests are rejected",
        });
      }
      // No Origin (curl/scripts) → normal handling (404 for GET /api/*).
      const noOrigin = await fetch(`http://127.0.0.1:${handle.port}/api/fleet`);
      expect(noOrigin.status).toBe(404);
      // /health is polled by non-browser tooling and carries no secrets.
      const health = await fetch(`http://127.0.0.1:${handle.port}/health`, {
        headers: { Origin: "http://evil.example" },
      });
      expect(health.status).toBe(200);
    } finally {
      handle.close();
    }
  });

  it("refuses send/abort/compact for web-rpc members; tui members still accepted", async () => {
    const enqueued: Array<Record<string, unknown>> = [];
    const enqueueOp = async (pid: number, op: Record<string, unknown>) => {
      enqueued.push({ pid, ...op });
      return { ok: true };
    };
    // A live, NON-owner web-rpc member: the owner-pid refusal (FIX 2) takes
    // precedence over the mode check, so process.pid here would report the
    // owner error, not the web-rpc one.
    const rpcMemberPid = await spawnLiveDummy();
    writeState(memberState("web-rpc", rpcMemberPid));
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      enqueueOp,
    });
    try {
      for (const op of ["send", "abort", "compact"] as const) {
        const r = await postOpsRaw(
          handle.port,
          op === "send"
            ? { op, pid: rpcMemberPid, text: "x" }
            : { op, pid: rpcMemberPid },
        );
        expect(r.status, op).toBe(400);
        // Finding 6: accurate for BOTH non-TUI shapes (this test is the
        // web-rpc one; the subagent/print one is tested below).
        expect((r.body as { error?: string }).error, op).toBe(
          "only attached TUI members can be driven via the web-UI ops queue (web-rpc children use the child_* ops; subagents have no ops path)",
        );
      }
      expect(enqueued.length).toBe(0);
    } finally {
      handle.close();
    }
    // The same ops for a tui member are still enqueued (a live, non-owner
    // member — FIX 2 only rejects sends to the owner's own pid).
    const tuiMemberPid = await spawnLiveDummy();
    writeState(memberState("tui", tuiMemberPid));
    const handle2 = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      enqueueOp,
    });
    try {
      const s = await postOpsRaw(handle2.port, {
        op: "send",
        pid: tuiMemberPid,
        text: "x",
      });
      expect(s.status).toBe(200);
      const a = await postOpsRaw(handle2.port, {
        op: "abort",
        pid: tuiMemberPid,
      });
      expect(a.status).toBe(200);
      const c = await postOpsRaw(handle2.port, {
        op: "compact",
        pid: tuiMemberPid,
      });
      expect(c.status).toBe(200);
      expect(enqueued).toEqual([
        { pid: tuiMemberPid, op: "send", text: "x" },
        { pid: tuiMemberPid, op: "abort" },
        { pid: tuiMemberPid, op: "compact" },
      ]);
    } finally {
      handle2.close();
    }
  });

  it("refuses send/abort/compact for print (subagent) members — the owner-election guard is not the only backstop", async () => {
    const enqueued: Array<Record<string, unknown>> = [];
    const enqueueOp = async (pid: number, op: Record<string, unknown>) => {
      enqueued.push({ pid, ...op });
      return { ok: true };
    };
    // A live, NON-owner subagent member (mode "print", flagged) — the
    // server-side refusal is the second line of defense: even if a
    // subagent ever reached the owner path (the original PoC), the web UI
    // could not queue ops into it.
    const printMemberPid = await spawnLiveDummy();
    writeState({
      owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
      members: [
        {
          pid: printMemberPid,
          startedAt: 1,
          cwd: "/proj",
          mode: "print",
          subagent: true,
          ops: [],
        },
      ],
    });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      enqueueOp,
    });
    try {
      for (const op of ["send", "abort", "compact"] as const) {
        const r = await postOpsRaw(
          handle.port,
          op === "send"
            ? { op, pid: printMemberPid, text: "x" }
            : { op, pid: printMemberPid },
        );
        expect(r.status, op).toBe(400);
        // Accurate for BOTH non-TUI shapes: web-rpc children
        // have the child_* ops; subagents have no ops path at all.
        expect((r.body as { error?: string }).error, op).toBe(
          "only attached TUI members can be driven via the web-UI ops queue (web-rpc children use the child_* ops; subagents have no ops path)",
        );
      }
      expect(enqueued.length).toBe(0);
    } finally {
      handle.close();
    }
  });

  it("refuses a send targeting the owner's own pid (FIX 2)", async () => {
    writeState(memberState("tui"));
    const enqueued: Array<Record<string, unknown>> = [];
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      enqueueOp: async (pid, op) => {
        enqueued.push({ pid, ...op });
        return { ok: true };
      },
    });
    try {
      // The server runs in the owner process, so process.pid IS the owner
      // pid. A send to it is refused (the owner is prompted in its terminal,
      // driven via the owner_* controls instead).
      const r = await postOpsRaw(handle.port, {
        op: "send",
        pid: process.pid,
        text: "hello owner",
      });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({
        ok: false,
        error:
          "the owner's own session is prompted in its terminal — use the owner controls",
      });
      // The send never reached the queue.
      expect(enqueued.length).toBe(0);
    } finally {
      handle.close();
    }
  });

  it("answers 413 on an oversize (>256 KB) /api/ops body", async () => {
    writeState(memberState("tui"));
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      const payload = JSON.stringify({
        op: "send",
        pid: process.pid,
        text: "x".repeat(262_144),
      });
      const outcome = await new Promise<string>((resolve) => {
        let settled = false;
        const done = (v: string) => {
          if (!settled) {
            settled = true;
            resolve(v);
          }
        };
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: handle.port,
            path: "/api/ops",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(payload)),
            },
          },
          (res) => {
            let data = "";
            res.on("data", (c: Buffer) => {
              data += c;
            });
            res.on("end", () => {
              res.destroy();
              done(`response:${res.statusCode}:${data.slice(0, 120)}`);
            });
          },
        );
        req.on("error", (err: NodeJS.ErrnoException) =>
          done(`error:${err.code ?? err.message}`),
        );
        req.on("aborted", () => done("aborted"));
        req.end(payload);
        setTimeout(() => done("timeout"), 5000);
      });
      // The server now answers a proper 413 (JSON, ok:false) BEFORE tearing
      // the connection down — never a silent drop, never a completed 200.
      expect(outcome.startsWith("response:413")).toBe(true);
      expect(outcome).toContain("payload too large");
      expect(outcome).toContain('"ok":false');
    } finally {
      handle.close();
    }
  });

  it("answers 400 (bad request body) on invalid JSON — no crash", async () => {
    writeState(memberState("tui"));
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{nope",
      });
      // A malformed body is answered, not dropped or turned into an
      // unhandled rejection (which would crash the owner process).
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/JSON body|bad request body/);
    } finally {
      handle.close();
    }
  });

  it("SSE: aborted clients are cleaned up; close() stays safe after fan-out", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 40 });
    try {
      const ctrl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${handle.port}/events`, {
        headers: { Accept: "text/event-stream" },
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
      });
      expect(res.status).toBe(200);
      // Verify the initial fleet.update arrives, then abort the client.
      let data = "";
      const reader = res.body!.getReader();
      while (!data.includes("event: fleet.update")) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        data += Buffer.from(chunk.value).toString("utf-8");
      }
      ctrl.abort();
      await reader.cancel().catch(() => {});
      // Snapshot change after the abort — the poll-loop fan-out must not
      // throw on the dead client. close() runs in finally.
      writeState({
        owner: { pid: process.pid, startedAt: 1, claimedAt: "t" },
        members: [],
      });
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      expect(() => handle.close()).not.toThrow();
    }
  });
});

describe("password auth (getPasswordHash)", () => {
  const PASSWORD = "s3cret-9x";
  const WRONG_PASSWORD = "wrong-pass";
  const SALT = "ab".repeat(32); // 64-hex (32-byte) salt, fixed for the tests
  const ITER = 100_000;
  // The v2 credential record the server validates: pbkdf2(PASSWORD, salt,
  // ITER, 32, sha256). A LEGACY 64-hex sha256 (the OLD scheme) is malformed.
  const RECORD = {
    v: 2,
    salt: SALT,
    iter: ITER,
    hash: pbkdf2Sync(
      PASSWORD,
      Buffer.from(SALT, "hex"),
      ITER,
      32,
      "sha256",
    ).toString("hex"),
  };
  const LEGACY_HASH = createHash("sha256")
    .update(PASSWORD, "utf8")
    .digest("hex");

  it("no hash (omitted callback) → no auth required, ops work as today", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      // Explicit "no hash → no auth required" assertion: even a bogus
      // token is accepted when no password is set.
      const r = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        {
          "X-Web-UI-Password": WRONG_PASSWORD,
        },
      );
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, tailed: [] });
      // /events needs no token either.
      const evil = await fetch(`http://127.0.0.1:${handle.port}/events`);
      expect(evil.status).toBe(200);
      await evil.body?.cancel().catch(() => {});
    } finally {
      handle.close();
    }
  });

  it("no hash (callback returning null) → still no auth required", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => null,
    });
    try {
      const r = await postOpsRaw(handle.port, { op: "untail", pid: 123 });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, tailed: [] });
    } finally {
      handle.close();
    }
  });

  it("record set: 401 without/wrong/empty password, 200 with the right one", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD,
    });
    try {
      // (a) no password header → 401 {ok:false,error:"password required"}.
      const none = await postOpsRaw(handle.port, { op: "untail", pid: 123 });
      expect(none.status).toBe(401);
      expect(none.body).toEqual({ ok: false, error: "password required" });
      // (b) wrong password → 401.
      const wrong = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        {
          "X-Web-UI-Password": WRONG_PASSWORD,
        },
      );
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual({ ok: false, error: "password required" });
      // (b2) an EMPTY password header is rejected (401), not treated as unset.
      const empty = await postOpsRaw(
        handle.port,
        {
          op: "untail",
          pid: 123,
        },
        {
          "X-Web-UI-Password": "",
        },
      );
      expect(empty.status).toBe(401);
      // (c) correct password via HEADER → op runs (no Origin header =
      // allowed by the same-origin rule, so a plain test-process fetch
      // stands in for the dashboard tab).
      const ok = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        {
          "X-Web-UI-Password": PASSWORD,
        },
      );
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true, tailed: [] });
      // (e) GET /events without a ticket → 401 (JSON, not an SSE stream —
      // the query-token form is gone; tickets are minted per connection).
      const ev = await fetch(`http://127.0.0.1:${handle.port}/events`);
      expect(ev.status).toBe(401);
      expect(await ev.json()).toEqual({
        ok: false,
        error: "password required",
      });
    } finally {
      handle.close();
    }
  });

  it("settings-read throw → FAIL CLOSED: 401 on /api/* and /events (B2)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => {
        throw new Error("settings unreadable");
      },
    });
    try {
      // A throw means "hash unknown" (unreadable/locked settings) — distinct
      // from the legitimate no-password null — and denying is the safe
      // direction for a control plane: the gate must FAIL CLOSED.
      const r = await postOpsRaw(handle.port, { op: "untail", pid: 123 });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ ok: false, error: "password required" });
      // Even a well-formed password header can't pass an unknown record.
      const withTok = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(withTok.status).toBe(401);
      expect(withTok.body).toEqual({ ok: false, error: "password required" });
      // /events fails closed the same way (there is no ticket to redeem).
      const ev = await fetch(`http://127.0.0.1:${handle.port}/events`);
      expect(ev.status).toBe(401);
      expect(await ev.json()).toEqual({
        ok: false,
        error: "password required",
      });
    } finally {
      handle.close();
    }
  });

  it("stream tickets: mint via op, one-shot /events exchange (B3)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD,
    });
    try {
      // (a) password set, /events WITHOUT a ticket → 401 (a credential is
      // never accepted in the URL — no `?token=` form at all).
      const noTicket = await fetch(`http://127.0.0.1:${handle.port}/events`);
      expect(noTicket.status).toBe(401);
      expect(await noTicket.json()).toEqual({
        ok: false,
        error: "password required",
      });
      // (b) mint: POST {op:"stream_ticket"} WITH the X-Web-UI-Password header
      // → 200 {ok, ticket, ttlMs: 60000} (no owner/mgr gate — any
      // authenticated API client may mint; re-minted per (re)connect).
      const mint = await postOpsRaw(
        handle.port,
        { op: "stream_ticket" },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(mint.status).toBe(200);
      const minted = mint.body as {
        ok: boolean;
        ticket: string;
        ttlMs: number;
      };
      expect(minted.ok).toBe(true);
      expect(typeof minted.ticket).toBe("string");
      expect(minted.ttlMs).toBe(60000);
      const ticket = minted.ticket;
      // (c) redeem: GET /events?ticket=<it> → 200 + the first SSE frame
      // (fleet.update) arrives (SSE read pattern from the smoke test).
      const ctrl = new AbortController();
      const es = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=${ticket}`,
        {
          headers: { Accept: "text/event-stream" },
          signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
        },
      );
      expect(es.status).toBe(200);
      expect(es.headers.get("content-type")).toMatch(/text\/event-stream/);
      let data = "";
      const reader = es.body!.getReader();
      while (!data.includes("event: fleet.update")) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        data += Buffer.from(chunk.value).toString("utf-8");
      }
      ctrl.abort();
      await reader.cancel().catch(() => {});
      // (d) reusing the SAME ticket on a second /events → 401 (one-shot:
      // a redeemed ticket is deleted on validation; the browser re-mints).
      const reuse = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=${ticket}`,
      );
      expect(reuse.status).toBe(401);
      expect(await reuse.json()).toEqual({
        ok: false,
        error: "password required",
      });
      // (e) a garbage ticket → 401.
      const garbage = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=deadbeef`,
      );
      expect(garbage.status).toBe(401);
      expect(await garbage.json()).toEqual({
        ok: false,
        error: "password required",
      });
      // (f) is covered by the "no hash" test above: with NO password, /events
      // without any ticket stays open (200) exactly as before — the ticket
      // exists only to keep the durable digest out of the URL.
    } finally {
      handle.close();
    }
  });

  it("expired stream ticket → 401 (short TTL — no 60 s wait)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD,
      streamTicketTtlMs: 50, // test seam; production default is 60_000
    });
    try {
      const mint = await postOpsRaw(
        handle.port,
        { op: "stream_ticket" },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(mint.status).toBe(200);
      const minted = mint.body as {
        ok: boolean;
        ticket: string;
        ttlMs: number;
      };
      expect(minted.ttlMs).toBe(50);
      const ticket = minted.ticket;
      await new Promise((r) => setTimeout(r, 100)); // outlive the 50 ms TTL
      const ev = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=${ticket}`,
      );
      expect(ev.status).toBe(401);
      expect(await ev.json()).toEqual({
        ok: false,
        error: "password required",
      });
    } finally {
      handle.close();
    }
  });

  it("stream tickets: repeated mints stay 200 by default (no cap at 3) (S1)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      // No password: the stream_ticket op is un-gated — three mints in a
      // row must all succeed (the default cap is 1000, far above this).
      for (let i = 0; i < 3; i++) {
        const m = await postOpsRaw(handle.port, { op: "stream_ticket" });
        expect(m.status).toBe(200);
        expect((m.body as { ticket: string }).ticket).toBeTruthy();
      }
    } finally {
      handle.close();
    }
  });

  it("stream tickets: expired tickets are swept at MINT, not only at redeem (S1)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD,
      streamTicketTtlMs: 50, // test seam; production default is 60_000
    });
    try {
      const m1 = await postOpsRaw(
        handle.port,
        { op: "stream_ticket" },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(m1.status).toBe(200);
      const t1 = (m1.body as { ticket: string }).ticket;
      await new Promise((r) => setTimeout(r, 100)); // outlive the 50 ms TTL
      // The NEXT mint sweeps t1 first (the /events gate only sweeps when a
      // password is set — this proves the mint-side sweep path).
      const m2 = await postOpsRaw(
        handle.port,
        { op: "stream_ticket" },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(m2.status).toBe(200);
      const t2 = (m2.body as { ticket: string }).ticket;
      expect(t2).not.toBe(t1);
      // t1 is gone (swept) → 401; t2 is fresh → redeemable.
      const stale = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=${t1}`,
      );
      expect(stale.status).toBe(401);
      expect(await stale.json()).toEqual({
        ok: false,
        error: "password required",
      });
      const fresh = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=${t2}`,
      );
      expect(fresh.status).toBe(200);
      await fresh.body?.cancel().catch(() => {});
    } finally {
      handle.close();
    }
  });

  it("stream tickets: pending-ticket cap → 429 until one is redeemed (S1)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD,
      streamTicketsMax: 3, // test seam; production default is 1000
    });
    try {
      const tickets: string[] = [];
      for (let i = 0; i < 3; i++) {
        const m = await postOpsRaw(
          handle.port,
          { op: "stream_ticket" },
          { "X-Web-UI-Password": PASSWORD },
        );
        expect(m.status).toBe(200);
        tickets.push((m.body as { ticket: string }).ticket);
      }
      // 4th mint with 3 unredeemed pending → 429, NO ticket in the body.
      const over = await postOpsRaw(
        handle.port,
        { op: "stream_ticket" },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(over.status).toBe(429);
      expect(over.body).toEqual({
        ok: false,
        error: "too many pending stream tickets",
      });
      expect("ticket" in (over.body as Record<string, unknown>)).toBe(false);
      // Redeem one via /events → 200 (one-shot: the ticket is consumed).
      const ctrl = new AbortController();
      const es = await fetch(
        `http://127.0.0.1:${handle.port}/events?ticket=${tickets[0]}`,
        {
          headers: { Accept: "text/event-stream" },
          signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
        },
      );
      expect(es.status).toBe(200);
      ctrl.abort();
      await es.body?.cancel().catch(() => {});
      // Capacity freed → the next mint succeeds again.
      const again = await postOpsRaw(
        handle.port,
        { op: "stream_ticket" },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(again.status).toBe(200);
    } finally {
      handle.close();
    }
  });

  it("malformed stored value (bare string) → FAIL CLOSED + one-time warn (S3)", async () => {
    writeState({ owner: null, members: [] });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const handle = await startWebUiServer({
        port: 0,
        pollMs: 60_000,
        getPasswordHash: () => "abc", // hand-edited settings, not a v2 record
      });
      try {
        const r1 = await postOpsRaw(handle.port, { op: "untail", pid: 123 });
        expect(r1.status).toBe(401);
        expect(r1.body).toEqual({ ok: false, error: "password required" });
        const ev1 = await fetch(`http://127.0.0.1:${handle.port}/events`);
        expect(ev1.status).toBe(401);
        expect(await ev1.json()).toEqual({
          ok: false,
          error: "password required",
        });
        // A second pair of requests: still 401, warn fired ONLY ONCE
        // (server-instance guard, not per request).
        const r2 = await postOpsRaw(handle.port, { op: "untail", pid: 123 });
        expect(r2.status).toBe(401);
        const ev2 = await fetch(`http://127.0.0.1:${handle.port}/events`);
        expect(ev2.status).toBe(401);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.[0]).toMatch(
          /web_ui_password_hash is malformed/,
        );
      } finally {
        handle.close();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("legacy bare 64-hex sha256 (old scheme) → MALFORMED → FAIL CLOSED + one-time warn", async () => {
    writeState({ owner: null, members: [] });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const handle = await startWebUiServer({
        port: 0,
        pollMs: 60_000,
        getPasswordHash: () => LEGACY_HASH,
      });
      try {
        // Even a header matching the correct password must NOT pass — the
        // stored legacy value is rejected as malformed (fail closed).
        const r = await postOpsRaw(
          handle.port,
          { op: "untail", pid: 123 },
          {
            "X-Web-UI-Password": PASSWORD,
          },
        );
        expect(r.status).toBe(401);
        expect(r.body).toEqual({ ok: false, error: "password required" });
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        handle.close();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("malformed OBJECT (wrong shape) → FAIL CLOSED + one-time warn (S3)", async () => {
    writeState({ owner: null, members: [] });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // An object that is NOT a well-formed v2 record (wrong v, bad salt).
      const handle = await startWebUiServer({
        port: 0,
        pollMs: 60_000,
        getPasswordHash: () => ({
          v: 2,
          salt: "xyz",
          iter: ITER,
          hash: "ab".repeat(32),
        }),
      });
      try {
        const r = await postOpsRaw(
          handle.port,
          { op: "untail", pid: 123 },
          { "X-Web-UI-Password": PASSWORD },
        );
        expect(r.status).toBe(401);
        expect(r.body).toEqual({ ok: false, error: "password required" });
        const ev = await fetch(`http://127.0.0.1:${handle.port}/events`);
        expect(ev.status).toBe(401);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.[0]).toMatch(
          /web_ui_password_hash is malformed/,
        );
      } finally {
        handle.close();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("KDF cache: a repeat request for the same password does not re-derive", async () => {
    writeState({ owner: null, members: [] });
    // Injectable KDF: counts derivations but uses the real pbkdf2 so a
    // wrong password yields a different digest (→ 401).
    let kdfCalls = 0;
    const kdf = (password: string, saltHex: string, iter: number) => {
      kdfCalls += 1;
      return pbkdf2Sync(
        password,
        Buffer.from(saltHex, "hex"),
        iter,
        32,
        "sha256",
      );
    };
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD,
      kdf: kdf as never,
    });
    try {
      // First request derives (1 call) and passes.
      const first = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 1 },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(first.status).toBe(200);
      expect(kdfCalls).toBe(1);
      // A second request with the SAME record + password is served from the
      // single-slot cache — NO re-derive.
      const second = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 1 },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(second.status).toBe(200);
      expect(kdfCalls).toBe(1);
      // A DIFFERENT password re-derives (the slot is keyed by record+password)
      // and the digest mismatch → 401.
      const third = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 1 },
        { "X-Web-UI-Password": WRONG_PASSWORD },
      );
      expect(third.status).toBe(401);
      expect(kdfCalls).toBe(2);
    } finally {
      handle.close();
    }
  });

  it("credential record changes apply lazily without a server restart", async () => {
    writeState({ owner: null, members: [] });
    let record: unknown = null;
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => record,
    });
    try {
      const open = await postOpsRaw(handle.port, { op: "untail", pid: 1 });
      expect(open.status).toBe(200);
      record = RECORD;
      const locked = await postOpsRaw(handle.port, { op: "untail", pid: 1 });
      expect(locked.status).toBe(401);
      const unlocked = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 1 },
        { "X-Web-UI-Password": PASSWORD },
      );
      expect(unlocked.status).toBe(200);
      record = null; // "clear" — the NEXT request is open again
      const reopened = await postOpsRaw(handle.port, { op: "untail", pid: 1 });
      expect(reopened.status).toBe(200);
    } finally {
      handle.close();
    }
  });
});

describe("bind host (password-gated LAN exposure)", () => {
  const SALT2 = "cd".repeat(32);
  const PW2 = "lan-pw-1234";
  const RECORD2 = {
    v: 2,
    salt: SALT2,
    iter: 100_000,
    hash: pbkdf2Sync(
      PW2,
      Buffer.from(SALT2, "hex"),
      100_000,
      32,
      "sha256",
    ).toString("hex"),
  };

  async function waitForHost(
    handle: { host: string },
    want: string,
    timeoutMs = 5000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (handle.host !== want) {
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for bind host ${want} (current: ${handle.host})`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("no password → bound 127.0.0.1 (loopback only)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      expect(handle.host).toBe("127.0.0.1");
      const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(res.status).toBe(200);
    } finally {
      handle.close();
    }
  });

  it("malformed record at startup → stays loopback (fail-closed, not LAN)", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => "legacy-bare-sha256",
    });
    try {
      expect(handle.host).toBe("127.0.0.1");
    } finally {
      handle.close();
    }
  });

  it("well-formed record at startup → bound 0.0.0.0 (LAN), gate active from the first request", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      getPasswordHash: () => RECORD2,
    });
    try {
      expect(handle.host).toBe("0.0.0.0");
      // loopback clients keep working on the 0.0.0.0 bind
      const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(res.status).toBe(200);
      // and the password gate is already in force
      const gated = await postOpsRaw(handle.port, { op: "untail", pid: 123 });
      expect(gated.status).toBe(401);
      expect(gated.body).toEqual({ ok: false, error: "password required" });
    } finally {
      handle.close();
    }
  });

  it("set/clear at runtime re-binds on the poll tick — both directions, same port", async () => {
    writeState({ owner: null, members: [] });
    let record: unknown = null;
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 25,
      getPasswordHash: () => record,
    });
    try {
      expect(handle.host).toBe("127.0.0.1");
      const portBefore = handle.port;
      // set → 0.0.0.0 within a few ticks
      record = RECORD2;
      await waitForHost(handle, "0.0.0.0");
      // the SAME port is kept across the rebind
      expect(handle.port).toBe(portBefore);
      const res = await fetch(`http://127.0.0.1:${portBefore}/health`);
      expect(res.status).toBe(200);
      // clear → back to loopback within a few ticks (the safe direction)
      record = null;
      await waitForHost(handle, "127.0.0.1");
      expect(handle.port).toBe(portBefore);
    } finally {
      handle.close();
    }
  });

  it("close() during a rebind does not restart the socket (race)", async () => {
    writeState({ owner: null, members: [] });
    let record: unknown = null;
    // Seam: hold rebindTo's re-listen callback (passed as server.close(cb))
    // so the test can drive close() inside the exact race window between
    // the rebind's close() and its re-listen. Without the closed-flag
    // guard in server.mjs, the re-listen would fire on a "closed" handle
    // and leave a live server squatting the port.
    let relistenCb: (() => void) | null = null;
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 25,
      getPasswordHash: () => record,
      createServer: ((opts: unknown) => {
        const srv = realCreateServer(opts as never);
        const realClose = srv.close.bind(srv);
        srv.close = ((cb?: () => void) => {
          if (cb && relistenCb === null) {
            relistenCb = cb; // the rebind's close: hold the re-listen
            return realClose();
          }
          return realClose(cb);
        }) as typeof srv.close;
        return srv;
      }) as typeof createServer,
    });
    try {
      const port = handle.port;
      // set → the poll tick runs rebindTo → server.close(re-listen cb)
      record = RECORD2;
      const deadline = Date.now() + 3000;
      while (relistenCb === null) {
        if (Date.now() > deadline) {
          throw new Error("rebind's close callback was never captured");
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      // the race: the handle is closed while the rebind's re-listen is
      // still pending
      handle.close();
      // …and now the re-listen callback fires (it would restart the
      // socket without the closed-flag guard)
      relistenCb!();
      await new Promise((r) => setTimeout(r, 50));
      // the "closed" handle must not be behind a live server
      const outcome = await fetch(`http://127.0.0.1:${port}/health`)
        .then((r) => `http:${r.status}`)
        .catch(() => "refused");
      expect(outcome).toBe("refused");
    } finally {
      record = null;
      handle.close();
    }
  });

  it("origin guard accepts the LAN origin (Host-header form) and still rejects foreign origins", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      const lanHost = `192.168.1.5:${handle.port}`;
      // a page served from the LAN origin may drive the API
      const ok = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        { Host: lanHost, Origin: `http://${lanHost}` },
      );
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true, tailed: [] });
      // the loopback form still works
      const loop = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        { Origin: `http://127.0.0.1:${handle.port}` },
      );
      expect(loop.status).toBe(200);
      // a foreign origin addressed to the LAN host is still rejected
      const evil = await postOpsRaw(
        handle.port,
        { op: "untail", pid: 123 },
        { Host: lanHost, Origin: "http://evil.example" },
      );
      expect(evil.status).toBe(403);
      expect(evil.body).toEqual({
        ok: false,
        error: "cross-origin requests are rejected",
      });
    } finally {
      handle.close();
    }
  });
});

describe("createSseRegistry", () => {
  function makeFakeRes(writeReturn: boolean) {
    const writes: string[] = [];
    const handlers: Record<string, () => void> = {};
    const end = vi.fn();
    return {
      writes,
      handlers,
      end,
      write: (s: string) => {
        writes.push(s);
        return writeReturn;
      },
      on: (ev: string, cb: () => void) => {
        handlers[ev] = cb;
      },
    };
  }

  it("stalled below threshold survives; drain resets pending → more writes still survive", () => {
    const registry = createSseRegistry({ maxBufferedBytes: 100 });
    const fake = makeFakeRes(false);
    const conn = registry.add(fake as never);
    expect(registry.size()).toBe(1);

    // 60 bytes: below the 100-byte threshold.
    registry.send(conn, "a".repeat(60));
    expect(registry.size()).toBe(1);
    expect(fake.end).not.toHaveBeenCalled();
    expect(conn.pending).toBe(60);

    // Fire drain → pending resets.
    fake.handlers["drain"]();
    expect(conn.pending).toBe(0);

    // More writes still survive.
    registry.send(conn, "b".repeat(60));
    expect(registry.size()).toBe(1);
    expect(fake.end).not.toHaveBeenCalled();
  });

  it("stalled over threshold: dropped (end called, size 0), later send is no-op", () => {
    const registry = createSseRegistry({ maxBufferedBytes: 100 });
    const fake = makeFakeRes(false);
    const conn = registry.add(fake as never);

    // 150 bytes: over the 100-byte threshold.
    registry.send(conn, "a".repeat(150));
    expect(registry.size()).toBe(0);
    expect(fake.end).toHaveBeenCalled();
    expect(conn.dropped).toBe(true);

    // Later send is a no-op.
    registry.send(conn, "b".repeat(10));
    expect(fake.writes.length).toBe(1); // only the first write
  });

  it("write-true client: unlimited writes, pending never accumulates, size 1", () => {
    const registry = createSseRegistry({ maxBufferedBytes: 100 });
    const fake = makeFakeRes(true);
    const conn = registry.add(fake as never);

    for (let i = 0; i < 100; i++) {
      registry.send(conn, "x".repeat(500)); // way over threshold per write
    }
    expect(registry.size()).toBe(1);
    expect(fake.end).not.toHaveBeenCalled();
    expect(conn.pending).toBe(0);
    expect(fake.writes.length).toBe(100);
  });

  it("closeAll drops everyone", () => {
    const registry = createSseRegistry({ maxBufferedBytes: 100 });
    const fake1 = makeFakeRes(true);
    const fake2 = makeFakeRes(true);
    const conn1 = registry.add(fake1 as never);
    const conn2 = registry.add(fake2 as never);
    expect(registry.size()).toBe(2);

    registry.closeAll();
    expect(registry.size()).toBe(0);
    expect(fake1.end).toHaveBeenCalled();
    expect(fake2.end).toHaveBeenCalled();
    expect(conn1.dropped).toBe(true);
    expect(conn2.dropped).toBe(true);
  });
});

describe("SSE backpressure (real server)", () => {
  it("active reader is never dropped with sseMaxBufferedBytes: 1", async () => {
    writeState({ owner: null, members: [] });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      sseMaxBufferedBytes: 1,
    });
    try {
      const ctrl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${handle.port}/events`, {
        headers: { Accept: "text/event-stream" },
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(5000)]),
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let data = "";
      // Read until we get the ": ok" comment AND a fleet.update event.
      while (!data.includes("event: fleet.update")) {
        const { value, done } = await reader.read();
        expect(done).toBe(false);
        data += dec.decode(value, { stream: true });
      }
      expect(data).toContain(": ok");
      expect(data).toContain("event: fleet.update");
      ctrl.abort();
      await reader.cancel().catch(() => {});
    } finally {
      handle.close();
    }
  });
});

describe("DEFAULT_FLEET_POLL_MS", () => {
  it("is the ≤1 Hz fan-out cadence", () => {
    expect(DEFAULT_FLEET_POLL_MS).toBe(1000);
  });
});

describe("P3 owner controls + RPC child ops", () => {
  function fakeOwnerControls() {
    const calls: Array<unknown[]> = [];
    return {
      calls,
      listModels: async () => ({
        models: [{ provider: "p", id: "m" }],
        current: { provider: "p", id: "m" },
      }),
      setModel: async (p: string, i: string) => {
        calls.push(["setModel", p, i]);
        return { provider: p, id: i, ok: true };
      },
      getThinking: () => ({
        level: "medium",
        levels: ["off", "low", "medium"],
      }),
      setThinking: (l: string) => {
        calls.push(["setThinking", l]);
        return { level: l };
      },
      getTools: () => ({ active: ["read"], all: ["read", "edit"] }),
      setTools: (t: string[]) => {
        calls.push(["setTools", t]);
        return { active: t };
      },
      rename: (n: string) => {
        calls.push(["rename", n]);
        return { ok: true };
      },
      compact: () => {
        calls.push(["compact"]);
        return { ok: true };
      },
      stop: () => {
        calls.push(["stop"]);
        return { ok: true };
      },
      quit: () => {
        calls.push(["quit"]);
        return { ok: true };
      },
      usage: () => ({ tokens: 10, percent: 5 }),
      isIdle: () => true,
      commands: () => [{ name: "new", drivable: "terminal" }],
    };
  }
  function fakeRpcMgr(allowed: string[] = ["/allowed"]) {
    const calls: Array<unknown[]> = [];
    const rec: Array<Record<string, unknown>> = [];
    let n = 0;
    // Test hook: make the NEXT spawnChild reject (the spawn-failure error
    // path — the success path only creates "ready" records).
    let failSpawnMessage: string | null = null;
    return {
      calls,
      setFailSpawn(message: string | null) {
        failSpawnMessage = message;
      },
      // Exposed so a test can push a DEAD child record (with a stderrTail)
      // directly — the spawnChild path only creates "ready" records.
      rec,
      listChildren: () =>
        rec.map((r) => ({
          id: r.id,
          pid: r.pid,
          cwd: r.cwd,
          sessionFile: r.sessionFile,
          status: r.status,
          createdAt: 1,
          // Pass the rolling stderr tail through:
          // the server must sanitize it before surfacing.
          ...(r.stderrTail !== undefined ? { stderrTail: r.stderrTail } : {}),
        })),
      listAllowedDirs: () => allowed,
      listSessions: (cwd: string) => {
        calls.push(["listSessions", cwd]);
        return [{ path: "/p/s.jsonl", mtimeMs: 1, name: "sess" }];
      },
      spawnChild: async (o: Record<string, unknown>) => {
        calls.push(["spawnChild", o]);
        if (failSpawnMessage !== null) {
          const msg = failSpawnMessage;
          failSpawnMessage = null; // one-shot
          throw new Error(msg);
        }
        const id = ++n;
        rec.push({
          id,
          pid: 1000 + id,
          cwd: o.cwd,
          sessionFile: null,
          status: "ready",
        });
        return { id, pid: 1000 + id, sessionFile: null };
      },
      resumeChild: async (o: Record<string, unknown>) => {
        calls.push(["resumeChild", o]);
        return { id: 999, pid: 9999, sessionFile: o.sessionFile };
      },
      prompt: async (id: number, msg: string) => {
        calls.push(["prompt", id, msg]);
        return {};
      },
      steer: async (id: number, msg: string) => {
        calls.push(["steer", id, msg]);
        return {};
      },
      followUp: async (id: number, msg: string) => {
        calls.push(["followUp", id, msg]);
        return {};
      },
      abort: async (id: number) => {
        calls.push(["abort", id]);
        return {};
      },
      abortBash: async (id: number) => {
        calls.push(["abortBash", id]);
        return {};
      },
      compact: async (id: number, ci?: string) => {
        calls.push(["compact", id, ci]);
        return {};
      },
      setModel: async (id: number, p: string, m: string) => {
        calls.push(["setModel", id, p, m]);
        return {};
      },
      cycleModel: async (id: number) => {
        calls.push(["cycleModel", id]);
        return {};
      },
      setThinkingLevel: async (id: number, l: string) => {
        calls.push(["setThinkingLevel", id, l]);
        return {};
      },
      newSession: async (id: number, ps?: string) => {
        calls.push(["newSession", id, ps]);
        return {};
      },
      switchSession: async (id: number, sp: string) => {
        calls.push(["switchSession", id, sp]);
        return {};
      },
      fork: async (id: number, e: string) => {
        calls.push(["fork", id, e]);
        return {};
      },
      clone: async (id: number) => {
        calls.push(["clone", id]);
        return {};
      },
      exportHtml: async (id: number, op?: string) => {
        calls.push(["exportHtml", id, op]);
        return {};
      },
      getEntries: async (id: number, s?: string) => {
        calls.push(["getEntries", id, s]);
        return [];
      },
      getTree: async (id: number) => {
        calls.push(["getTree", id]);
        return [];
      },
      getSessionStats: async (id: number) => {
        calls.push(["getSessionStats", id]);
        return {};
      },
      setSessionName: async (id: number, nm: string) => {
        calls.push(["setSessionName", id, nm]);
        return {};
      },
      getSessionId: async (id: number) => {
        calls.push(["getSessionId", id]);
        return "sess-x";
      },
      getCommands: async (id: number) => {
        calls.push(["getCommands", id]);
        return [{ name: "new", drivable: "terminal" }];
      },
      pendingExtRequests: (id: number) => {
        calls.push(["pendingExtRequests", id]);
        return [{ id: "ext-1", method: "select" }];
      },
      respondExtension: (
        id: number,
        reqId: string,
        resp: Record<string, unknown>,
      ) => {
        calls.push(["respondExtension", id, reqId, resp]);
        return true;
      },
      closeChild: (id: number) => {
        calls.push(["closeChild", id]);
        rec.length = 0;
        return true;
      },
      close: () => {
        calls.push(["close"]);
      },
    };
  }

  function ownerState(pid: number) {
    return { owner: { pid, startedAt: 1, claimedAt: "t" }, members: [] };
  }
  function postOps(base: string, body: unknown) {
    return fetch(`${base}/api/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (res) => ({ status: res.status, body: await res.json() }));
  }

  it("gates owner ops on ownership (403 when another pid owns)", async () => {
    writeState(ownerState(999999));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const c = await postOps(base, { op: "owner_control", name: "stop" });
      expect(c.status).toBe(403);
      const ch = await postOps(base, { op: "children" });
      expect(ch.status).toBe(403);
      expect(oc.calls.length).toBe(0);
      expect(mgr.calls.length).toBe(0);
    } finally {
      handle.close();
    }
  });

  it("dispatches owner controls + reads when this pid owns", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const stop = await postOps(base, { op: "owner_control", name: "stop" });
      expect(stop.status).toBe(200);
      expect(oc.calls).toContainEqual(["stop"]);
      const think = await postOps(base, {
        op: "owner_control",
        name: "set_thinking",
        level: "low",
      });
      expect(think.status).toBe(200);
      expect(oc.calls).toContainEqual(["setThinking", "low"]);
      const model = await postOps(base, {
        op: "owner_control",
        name: "set_model",
        provider: "p",
        modelId: "m",
      });
      expect(model.status).toBe(200);
      expect(oc.calls).toContainEqual(["setModel", "p", "m"]);
      const bad = await postOps(base, { op: "owner_control", name: "bogus" });
      expect(bad.status).toBe(400);
      const models = await postOps(base, { op: "owner_models" });
      expect(models.status).toBe(200);
      expect(models.body.models).toHaveLength(1);
      const usage = await postOps(base, { op: "owner_usage" });
      expect(usage.body.isIdle).toBe(true);
      const cmds = await postOps(base, { op: "owner_commands" });
      expect(cmds.body.commands).toHaveLength(1);
    } finally {
      handle.close();
    }
  });

  it("dispatches child lifecycle + dirs/sessions when this pid owns", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    // A REAL existing dir on the fake allowlist — isAllowedDir realpaths
    // both sides and fails closed on missing paths, so the B5 sessions
    // allowlist check needs a path that exists (mkTmp → cleaned by the
    // shared tmpRoots teardown).
    const realAllowed = mkTmp("allowed");
    const mgr = fakeRpcMgr([realAllowed]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const dirs = await postOps(base, { op: "dirs" });
      expect(dirs.body.dirs).toEqual([realAllowed]);
      // B5 (L1): a cwd OUTSIDE the spawn allowlist is refused — the
      // sessions listing never reaches the manager for arbitrary dirs.
      const denied = await postOps(base, { op: "sessions", cwd: "/p" });
      expect(denied.status).toBe(400);
      expect(denied.body).toEqual({
        ok: false,
        error: "directory is not on the web-UI spawn allowlist",
      });
      expect(mgr.calls).not.toContainEqual(["listSessions", "/p"]);
      // …and an ALLOWED cwd still lists sessions (already-expanded cwd —
      // the manager's internal expandHome is a no-op on absolute paths).
      const sess = await postOps(base, { op: "sessions", cwd: realAllowed });
      expect(sess.status).toBe(200);
      expect(mgr.calls).toContainEqual(["listSessions", realAllowed]);
      expect(sess.body.sessions).toHaveLength(1);
      const spawn = await postOps(base, {
        op: "child_spawn",
        cwd: "/p",
        initialPrompt: "hi",
      });
      expect(spawn.status).toBe(200);
      expect(mgr.calls).toContainEqual([
        "spawnChild",
        { cwd: "/p", initialPrompt: "hi" },
      ]);
      const prompt = await postOps(base, {
        op: "child_prompt",
        id: 1,
        message: "hello",
      });
      expect(prompt.status).toBe(200);
      expect(mgr.calls).toContainEqual(["prompt", 1, "hello"]);
      await postOps(base, { op: "child_set_thinking", id: 1, level: "low" });
      expect(mgr.calls).toContainEqual(["setThinkingLevel", 1, "low"]);
      const ext = await postOps(base, {
        op: "child_ext_response",
        id: 1,
        reqId: "ext-1",
        response: { value: "a" },
      });
      expect(ext.status).toBe(200);
      expect(mgr.calls).toContainEqual([
        "respondExtension",
        1,
        "ext-1",
        { value: "a" },
      ]);
      const close = await postOps(base, { op: "child_close", id: 1 });
      expect(close.body.closed).toBe(true);
      expect(mgr.calls).toContainEqual(["closeChild", 1]);
    } finally {
      handle.close();
    }
  });

  it("children op: the stderrTail is sanitized before surfacing (paths masked, newlines collapsed)", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    // A dead child whose rolling stderr tail carries arbitrary child
    // output: a path-like token (the child's crash trace naming its cwd)
    // + control whitespace + a >4 KB run (the manager already caps the
    // tail — the server must MASK, not re-truncate).
    const rawTail =
      "fatal: cannot open /allowed/proj/secrets/api-key.txt\n" +
      "line2\twith\ttabs\r\n" +
      "x".repeat(5000);
    mgr.rec.push({
      id: 77,
      pid: 4242,
      cwd: "/allowed/proj",
      sessionFile: null,
      status: "dead",
      stderrTail: rawTail,
    });
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const ch = await postOps(base, { op: "children" });
      expect(ch.status).toBe(200);
      const child = (ch.body.children as Array<Record<string, unknown>>).find(
        (c) => c.id === 77,
      );
      expect(child).toBeDefined();
      // The path token is masked (the same contract as every other
      // server-emitted error string)…
      expect(child!.stderrTail).not.toContain("/allowed/proj/secrets");
      expect(child!.stderrTail).toContain("<path>");
      // …control whitespace is collapsed…
      expect(child!.stderrTail).toContain("line2 with tabs");
      // …including NEWLINES: the tail is surfaced as one line (the
      // sanitizer's whitespace collapse is intentional, not accidental).
      expect(child!.stderrTail).not.toMatch(/\n|\r|\t/);
      // …and the tail is NOT truncated beyond the manager's own cap
      // (sanitized with its own length as the cap: mask, don't cut).
      expect(child!.stderrTail).toBe(
        "fatal: cannot open <path> line2 with tabs " + "x".repeat(5000),
      );
    } finally {
      handle.close();
    }
  });

  it("child_spawn failure: the path-specific 2000-char error cap preserves the stderr tail (the generic 300 would cut it)", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    // The manager's failure shape (rpc-children.ts): a prefix + the
    // child's stderr tail. The tail alone is 2500 chars — under the
    // GENERIC 300-char cap the diagnostic would be cut to ~200 usable
    // chars, which is what made spawn failures undiagnosable. Layout
    // constraints (the mask, not the cap, is what they test):
    //  - the path token comes BEFORE the long run — a run of segment
    //    chars directly after a path is masked as a spaced path
    //    continuation, and the run must land before the 2000 cut so
    //    the cap is proven, not just the mask.
    const rawMsg =
      "web-UI child failed to start: spawn /allowed EACCES\n" +
      "stderr: fatal: cannot open /allowed/proj/secrets/key.txt: " +
      "Permission denied (errno 13) " +
      "y".repeat(2500);
    mgr.setFailSpawn(rawMsg);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, {
        op: "child_spawn",
        cwd: "/allowed",
        initialPrompt: "hi",
      });
      expect(r.status).toBe(400);
      expect(r.body.ok).toBe(false);
      const err = String(r.body.error);
      // The 2000-char cap is in effect: the error is truncated AT 2000
      // (a regression to the generic 300 would yield length 300) …
      expect(err.length).toBe(2000);
      // …the stderr tail content reaches the cap …
      expect(err.endsWith("y".repeat(50))).toBe(true);
      // …path tokens in the child's stderr stay masked …
      expect(err).not.toContain("/allowed/proj");
      expect(err).toContain("<path>");
      // …and the manager's prefix survives.
      expect(err).toContain("web-UI child failed to start");
    } finally {
      handle.close();
    }
  });

  it("child_ext_response: validates reqId/response BEFORE the manager (S2)", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const BAD = {
      ok: false,
      error:
        "child_ext_response requires a string reqId and an object response",
    };
    try {
      // (a) string response → 400 (it would spread index keys into the
      // child's stdin line) and the manager is never touched.
      const str = await postOps(base, {
        op: "child_ext_response",
        id: 1,
        reqId: "ext-1",
        response: "nope",
      });
      expect(str.status).toBe(400);
      expect(str.body).toEqual(BAD);
      // (b) array response → 400.
      const arr = await postOps(base, {
        op: "child_ext_response",
        id: 1,
        reqId: "ext-1",
        response: [1, 2],
      });
      expect(arr.status).toBe(400);
      expect(arr.body).toEqual(BAD);
      // (c) empty reqId → 400.
      const empty = await postOps(base, {
        op: "child_ext_response",
        id: 1,
        reqId: "",
        response: { value: "a" },
      });
      expect(empty.status).toBe(400);
      expect(empty.body).toEqual(BAD);
      // The three invalid requests above must NOT have reached the
      // manager at all (no respondExtension call).
      expect(mgr.calls.filter((c) => c[0] === "respondExtension")).toHaveLength(
        0,
      );
      // (d) valid shape → 200 {ok:true} + manager called with `resp`.
      const ok = await postOps(base, {
        op: "child_ext_response",
        id: 1,
        reqId: "ext-1",
        response: { value: "a" },
      });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true });
      expect(mgr.calls).toContainEqual([
        "respondExtension",
        1,
        "ext-1",
        { value: "a" },
      ]);
    } finally {
      handle.close();
    }
  });

  it("add_dir/remove_dir: the usageError names the missing key — per-key messages, not generic", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    const addCalls: string[] = [];
    const removeCalls: string[] = [];
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      ownerControls: oc as never,
      rpcMgr: mgr as never,
      addAllowedDir: async (dir: string) => {
        addCalls.push(dir);
        return { ok: true };
      },
      removeAllowedDir: async (dir: string) => {
        removeCalls.push(dir);
        return { ok: true };
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const dirMsg =
      "dir: a spawn directory under an allowed dir is required (see /web-ui-dirs list)";
    try {
      // Missing dir → 400 with the PER-KEY message (the old code answered
      // `path: a filesystem path is required` — the generic key).
      const r1 = await postOps(base, { op: "add_dir" });
      expect(r1.status).toBe(400);
      expect(r1.body).toEqual({ ok: false, error: dirMsg });
      // Whitespace-only dir → same per-key message.
      const r2 = await postOps(base, { op: "add_dir", dir: "   " });
      expect(r2.status).toBe(400);
      expect(r2.body).toEqual({ ok: false, error: dirMsg });
      const r3 = await postOps(base, { op: "remove_dir", dir: "" });
      expect(r3.status).toBe(400);
      expect(r3.body).toEqual({ ok: false, error: dirMsg });
      // Nothing leaked to the callbacks.
      expect(addCalls).toEqual([]);
      expect(removeCalls).toEqual([]);
      // A VALID dir still reaches the callbacks (behavior preserved).
      const okAdd = await postOps(base, { op: "add_dir", dir: "/x" });
      expect(okAdd.status).toBe(200);
      const okRm = await postOps(base, { op: "remove_dir", dir: "/x" });
      expect(okRm.status).toBe(200);
      expect(addCalls).toEqual(["/x"]);
      expect(removeCalls).toEqual(["/x"]);
    } finally {
      handle.close();
    }
  });

  it("add_dir: over-broad roots (/ , /home) refused without a dashboard password, allowed with one", async () => {
    writeState(ownerState(process.pid));
    const oc = fakeOwnerControls();
    const mgr = fakeRpcMgr();
    // A v2 credential record for "pw-9z" (same shape the password tests use).
    const SALT = "cd".repeat(32);
    const record = {
      v: 2,
      salt: SALT,
      iter: 100_000,
      hash: pbkdf2Sync(
        "pw-9z",
        Buffer.from(SALT, "hex"),
        100_000,
        32,
        "sha256",
      ).toString("hex"),
    };
    const addCalls: string[] = [];
    const addAllowedDir = async (dir: string) => {
      addCalls.push(dir);
      return { ok: true };
    };
    const mk = (opts: Record<string, unknown> = {}) =>
      startWebUiServer({
        port: 0,
        pollMs: 60_000,
        ownerPid: process.pid,
        ownerControls: oc as never,
        rpcMgr: mgr as never,
        addAllowedDir,
        ...opts,
      });
    const post = async (
      port: number,
      body: unknown,
      headers: Record<string, string> = {},
    ) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };

    // No password set: / and /home subsume other users' home dirs —
    // refused with a clear explanation; nothing reaches the callback.
    const h1 = await mk();
    try {
      for (const d of ["/", "/home", "/home/"]) {
        const r = await post(h1.port, { op: "add_dir", dir: d });
        expect(r.status).toBe(400);
        expect(r.body.error).toMatch(/password/);
      }
      expect(addCalls).toEqual([]);
      // A specific user's OWN dir is fine without a password.
      const ok = await post(h1.port, { op: "add_dir", dir: "/home/tom" });
      expect(ok.status).toBe(200);
      expect(addCalls).toEqual(["/home/tom"]);
    } finally {
      h1.close();
    }

    // Password set: the owner explicitly chose the broad scope — allowed
    // (the authenticated request carries the password header).
    const h2 = await mk({ getPasswordHash: () => record });
    try {
      for (const d of ["/", "/home"]) {
        const r = await post(
          h2.port,
          { op: "add_dir", dir: d },
          {
            "X-Web-UI-Password": "pw-9z",
          },
        );
        expect(r.status).toBe(200);
      }
    } finally {
      h2.close();
    }
    expect(addCalls).toEqual(["/home/tom", "/", "/home"]);
  });

  it("returns 400 when the control surface / manager is not wired", async () => {
    writeState(ownerState(process.pid));
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const c = await postOps(base, { op: "owner_control", name: "stop" });
      expect(c.status).toBe(400);
      expect(c.body.error).toMatch(/owner controls unavailable/);
      const ch = await postOps(base, { op: "children" });
      expect(ch.status).toBe(400);
      expect(ch.body.error).toMatch(/child manager unavailable/);
    } finally {
      handle.close();
    }
  });
});

describe("workflow ops", () => {
  /** Minimal fake rpc manager: only the surfaces the workflow.* ops
   *  touch (listAllowedDirs, spawnChild) + the bookkeeping the op switch
   *  may call (listChildren/close). */
  function wfFakeMgr(
    allowed: string[],
    spawn?: (
      o: Record<string, unknown>,
    ) => Promise<{ id: number; pid: number; sessionFile: string | null }>,
  ) {
    const spawnCalls: Array<Record<string, unknown>> = [];
    let n = 0;
    return {
      spawnCalls,
      listChildren: () => [],
      listAllowedDirs: () => allowed,
      listSessions: () => [],
      spawnChild: async (o: Record<string, unknown>) => {
        spawnCalls.push(o);
        if (spawn) return spawn(o);
        const id = ++n;
        return { id, pid: 5000 + id, sessionFile: null };
      },
      close: () => {},
    };
  }

  function ownerState(pid: number) {
    return { owner: { pid, startedAt: 1, claimedAt: "t" }, members: [] };
  }
  function postOps(base: string, body: unknown) {
    return fetch(`${base}/api/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (res) => ({ status: res.status, body: await res.json() }));
  }

  it("gates workflow.* on ownership (403 when another pid owns)", async () => {
    writeState(ownerState(999999));
    const realAllowed = mkTmp("wf-allowed");
    const mgr = wfFakeMgr([realAllowed]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      for (const body of [
        { op: "workflow.list", cwd: realAllowed },
        { op: "workflow.validate", doc: {} },
        { op: "workflow.status", child: 1 },
      ]) {
        const r = await postOps(base, body);
        expect(r.status, body.op).toBe(403);
      }
      expect(mgr.spawnCalls.length).toBe(0);
    } finally {
      handle.close();
    }
  });

  it("returns 400 when the child manager is not wired", async () => {
    writeState(ownerState(process.pid));
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.list", cwd: "/tmp" });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/child manager unavailable/);
    } finally {
      handle.close();
    }
  });

  it("enforces the dir allowlist (cwd outside → 400)", async () => {
    writeState(ownerState(process.pid));
    const realAllowed = mkTmp("wf-allowed2");
    const outside = mkTmp("wf-outside");
    const mgr = wfFakeMgr([realAllowed]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.list", cwd: outside });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/allowlist/);
      const noCwd = await postOps(base, { op: "workflow.list" });
      expect(noCwd.status).toBe(400);
      expect(noCwd.body.error).toMatch(/cwd/);
    } finally {
      handle.close();
    }
  });

  it("workflow.validate: invalid doc → 400 with the error list; valid → 200", async () => {
    writeState(ownerState(process.pid));
    const mgr = wfFakeMgr([]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const bad = await postOps(base, {
        op: "workflow.validate",
        doc: { name: "ok-name", nodes: {}, edges: [] },
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/at least one node/);

      const doc = {
        name: "ok-name",
        version: 1,
        nodes: { a: { type: "code", code: "(ctx) => 'x'" } },
        edges: [],
      };
      const good = await postOps(base, { op: "workflow.validate", doc });
      expect(good.status).toBe(200);
      expect(good.body.workflow.name).toBe("ok-name");
    } finally {
      handle.close();
    }
  });

  it("workflow.list/get/save/delete round-trip in a real tmp dir", async () => {
    writeState(ownerState(process.pid));
    const cwd = mkTmp("wf-storage");
    const mgr = wfFakeMgr([cwd]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const empty = await postOps(base, { op: "workflow.list", cwd });
      expect(empty.status).toBe(200);
      expect(empty.body.workflows).toEqual([]);

      const doc = {
        name: "rt-wf",
        version: 1,
        nodes: { a: { type: "code", code: "(ctx) => 'x'" } },
        edges: [],
      };
      const saved = await postOps(base, {
        op: "workflow.save",
        cwd,
        name: "rt-wf",
        doc,
      });
      expect(saved.status).toBe(200);
      expect(saved.body.path).toContain(
        join(cwd, ".little-coder", "workflows", "rt-wf.json"),
      );

      const listed = await postOps(base, { op: "workflow.list", cwd });
      expect(listed.body.workflows).toEqual([
        { name: "rt-wf", scope: "project" },
      ]);

      const got = await postOps(base, {
        op: "workflow.get",
        cwd,
        name: "rt-wf",
      });
      expect(got.status).toBe(200);
      expect(got.body.workflow.nodes).toEqual(doc.nodes);
      expect(got.body.scope).toBe("project");

      // save validates first: an INVALID doc never touches disk.
      const badSave = await postOps(base, {
        op: "workflow.save",
        cwd,
        name: "bad-wf",
        doc: { name: "bad-wf", nodes: {}, edges: [] },
      });
      expect(badSave.status).toBe(400);

      const del = await postOps(base, {
        op: "workflow.delete",
        cwd,
        name: "rt-wf",
      });
      expect(del.status).toBe(200);
      const listed2 = await postOps(base, { op: "workflow.list", cwd });
      expect(listed2.body.workflows).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("workflow.agents resolves through the injected callback", async () => {
    writeState(ownerState(process.pid));
    const cwd = mkTmp("wf-agents");
    const mgr = wfFakeMgr([cwd]);
    const agentCalls: string[] = [];
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
      workflowAgents: async (d: string) => {
        agentCalls.push(d);
        return [{ name: "RESEARCH", description: "r", source: "builtin" }];
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.agents", cwd });
      expect(r.status).toBe(200);
      expect(r.body.agents).toEqual([
        { name: "RESEARCH", description: "r", source: "builtin" },
      ]);
      expect(agentCalls).toEqual([cwd]);
    } finally {
      handle.close();
    }
  });

  // The REAL pipeline wiring webui/index.ts hands the owner server (the .mjs
  // server can't import the TS extension tree, so the catalog pipeline rides
  // in as this callback): discover → resolved project dir → trust gate →
  // redact → slim map (identity + defaults only).
  function realWorkflowAgents(d: string): Record<string, unknown>[] {
    const catalog = discoverAgentCatalog(d);
    const dir = projectAgentsDirFor(catalog);
    const agents = redactProjectAgents(
      catalog,
      dir ? areProjectAgentsTrusted(readSettings(), dir) : true,
    );
    return agents.map((a) => ({
      name: a.name,
      description: a.description,
      source: a.source,
      ...(a.model ? { model: a.model } : {}),
      ...(a.thinking ? { thinking: a.thinking } : {}),
    }));
  }

  /** Plant a project agent under `<cwd>/.pi/agents` (the discovery source
   *  the trust gate protects). */
  function projectAgentFixture(cwd: string): void {
    const projDir = join(cwd, ".pi", "agents");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "secret-agent.md"),
      [
        "---",
        "name: SECRET-AGENT",
        "description: repo-controlled description",
        "---",
        "",
        "You are a test project agent.",
      ].join("\n"),
    );
  }

  it("workflow.agents: the real pipeline redacts an UNTRUSTED project agent (slim shape; built-ins untouched)", async () => {
    writeState(ownerState(process.pid));
    const cwd = mkTmp("wf-agents-real");
    projectAgentFixture(cwd);
    const mgr = wfFakeMgr([cwd]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
      workflowAgents: realWorkflowAgents,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.agents", cwd });
      expect(r.status).toBe(200);
      const agents = r.body.agents as Array<Record<string, unknown>>;
      // Redacted (no settings grant) + slim shape: an agent that declares
      // neither model nor thinking carries exactly the three identity keys.
      expect(agents.find((a) => a.name === "SECRET-AGENT")).toEqual({
        name: "SECRET-AGENT",
        description: REDACTED_PROJECT_AGENT_DESCRIPTION,
        source: "project",
      });
      // A built-in passes through with its real description.
      const plan = agents.find((a) => a.name === "PLAN");
      expect(plan?.source).toBe("user");
      expect(typeof plan?.description).toBe("string");
      expect(plan?.description).not.toBe(REDACTED_PROJECT_AGENT_DESCRIPTION);
    } finally {
      handle.close();
    }
  });

  it("workflow.agents: a settings grant for the RESOLVED project dir keeps the real description", async () => {
    writeState(ownerState(process.pid));
    const cwd = mkTmp("wf-agents-trusted");
    projectAgentFixture(cwd);
    // The trust grant is keyed by the resolved project agents dir — the
    // same key the subagent tool's trust flow persists.
    const projDir = join(cwd, ".pi", "agents");
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR!, "settings.json"),
      JSON.stringify({
        little_coder: { trusted_project_agent_dirs: [projDir] },
      }),
    );
    const mgr = wfFakeMgr([cwd]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
      workflowAgents: realWorkflowAgents,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.agents", cwd });
      expect(r.status).toBe(200);
      const agents = r.body.agents as Array<Record<string, unknown>>;
      expect(agents.find((a) => a.name === "SECRET-AGENT")).toEqual({
        name: "SECRET-AGENT",
        description: "repo-controlled description",
        source: "project",
      });
    } finally {
      handle.close();
    }
  });

  it("workflow.templates returns the starter templates + snippet palette", async () => {
    writeState(ownerState(process.pid));
    const mgr = wfFakeMgr([]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.templates" });
      expect(r.status).toBe(200);
      expect(Object.keys(r.body.templates).sort()).toEqual([
        "plan-dual-review-final",
        "split-review",
        "triage",
      ]);
      expect(Array.isArray(r.body.snippets)).toBe(true);
      expect(r.body.snippets.length).toBeGreaterThan(0);
    } finally {
      handle.close();
    }
  });

  it("workflow.run spawns a child whose initial prompt runs the workflow", async () => {
    writeState(ownerState(process.pid));
    const cwd = mkTmp("wf-run");
    const mgr = wfFakeMgr([cwd]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      // Seed a valid workflow on disk (the run op requires it to exist).
      const saved = await postOps(base, {
        op: "workflow.save",
        cwd,
        name: "run-wf",
        doc: {
          name: "run-wf",
          version: 1,
          nodes: { a: { type: "code", code: "(ctx) => 'x'" } },
          edges: [],
        },
      });
      expect(saved.status).toBe(200);

      const r = await postOps(base, {
        op: "workflow.run",
        cwd,
        name: "run-wf",
        args: { q: "hi" },
      });
      expect(r.status).toBe(200);
      expect(r.body.childId).toBe(1);
      expect(r.body.pid).toBe(5001);
      expect(mgr.spawnCalls).toEqual([
        { cwd, initialPrompt: '/workflow run-wf {"q":"hi"}' },
      ]);

      // No args → bare run command.
      const r2 = await postOps(base, {
        op: "workflow.run",
        cwd,
        name: "run-wf",
      });
      expect(r2.status).toBe(200);
      expect(mgr.spawnCalls[1]).toEqual({
        cwd,
        initialPrompt: "/workflow run-wf",
      });

      // Non-string arg value → 400, nothing spawned.
      const bad = await postOps(base, {
        op: "workflow.run",
        cwd,
        name: "run-wf",
        args: { n: 5 },
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/must be a string/);
      // Array args → 400.
      const arr = await postOps(base, {
        op: "workflow.run",
        cwd,
        name: "run-wf",
        args: [1],
      });
      expect(arr.status).toBe(400);
      // Unknown workflow → 400.
      const missing = await postOps(base, {
        op: "workflow.run",
        cwd,
        name: "nope",
      });
      expect(missing.status).toBe(400);
      expect(missing.body.error).toMatch(/not found/);
      expect(mgr.spawnCalls.length).toBe(2);
    } finally {
      handle.close();
    }
  });

  it("workflow.status resolves through the injected callback", async () => {
    writeState(ownerState(process.pid));
    const mgr = wfFakeMgr([]);
    const statusCalls: number[] = [];
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
      workflowRunStatus: async (childId: number) => {
        statusCalls.push(childId);
        return { runId: "r1", status: "ok", nodes: { a: { status: "ok" } } };
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r = await postOps(base, { op: "workflow.status", child: 42 });
      expect(r.status).toBe(200);
      expect(r.body.run.runId).toBe("r1");
      expect(statusCalls).toEqual([42]);

      // null from the callback (no run detected) → { run: null }.
      // A bad child id is rejected before the callback runs.
      const bad = await postOps(base, { op: "workflow.status", child: "x" });
      expect(bad.status).toBe(400);
      expect(statusCalls).toEqual([42]);
    } finally {
      handle.close();
    }
  });

  it("returns 400 when the workflow callbacks are not wired", async () => {
    writeState(ownerState(process.pid));
    const cwd = mkTmp("wf-nowire");
    const mgr = wfFakeMgr([cwd]);
    const handle = await startWebUiServer({
      port: 0,
      pollMs: 60_000,
      ownerPid: process.pid,
      rpcMgr: mgr as never,
    });
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const a = await postOps(base, { op: "workflow.agents", cwd });
      expect(a.status).toBe(400);
      expect(a.body.error).toMatch(/agent catalog unavailable/);
      const s = await postOps(base, { op: "workflow.status", child: 1 });
      expect(s.status).toBe(400);
      expect(s.body.error).toMatch(/status unavailable/);
    } finally {
      handle.close();
    }
  });

  it("serves the editor page + script from www", async () => {
    const handle = await startWebUiServer({ port: 0, pollMs: 60_000 });
    try {
      const html = await fetch(`http://127.0.0.1:${handle.port}/workflow.html`);
      expect(html.status).toBe(200);
      expect(await html.text()).toContain("wfNodeColumns");
      const js = await fetch(`http://127.0.0.1:${handle.port}/workflow.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toMatch(/javascript/);
    } finally {
      handle.close();
    }
  });
});

describe("sanitizeErrorMessage (S11)", () => {
  it("masks path tokens whose segments contain =, +, @ or unicode chars", () => {
    // `=` and `+` in segment chars (crafted paths no longer leak raw).
    const a = sanitizeErrorMessage("failed to open /tmp/a=b/c+d/x");
    expect(a).toContain("<path>");
    expect(a).not.toContain("/tmp/a=b");
    // npm scoped pkg + dependency dirs.
    const b = sanitizeErrorMessage(
      "no such dep /@scope/pkg+dep/node_modules/x",
    );
    expect(b).toContain("<path>");
    expect(b).not.toContain("/@scope");
    // unicode segment chars (é/ö) still masked, not leaked.
    const c = sanitizeErrorMessage("cannot read /héllo/wörld/sub");
    expect(c).toContain("<path>");
    expect(c).not.toContain("/héllo");
    // Windows backslash runs stay masked (regression guard).
    expect(sanitizeErrorMessage("bad path C:\\Users\\tom\\docs")).toContain(
      "<path>",
    );
  });

  it("leaves path-free errors unchanged", () => {
    // Negative case: no path-like token → byte-identical string
    // (whitespace already single-spaced, under the 300-char cap).
    expect(sanitizeErrorMessage("failed to write state.json")).toBe(
      "failed to write state.json",
    );
  });

  it("caps at maxLen (default 300; the spawn path passes 2000)", () => {
    // Pins BOTH branches of the safeOp errorMaxLen wiring: a regression
    // that drops the spawn path's 2000 (or the default 300) changes the
    // length here or in the child_spawn failure test above.
    expect(sanitizeErrorMessage("z".repeat(500))).toHaveLength(300);
    expect(sanitizeErrorMessage("z".repeat(500), 2000)).toHaveLength(500);
  });

  it("L5: masks a spaced path as one unit (no fragment leaks)", () => {
    // A directory AND file with internal spaces: the entire run must become a
    // single <path> — no fragment of "My Projects" or the filename survives.
    const out = sanitizeErrorMessage(
      "failed to open /home/user/My Projects/x/file.ts",
    );
    expect(out).toContain("<path>");
    expect(out).not.toContain("My Projects");
    expect(out).not.toContain("Projects");
    expect(out).not.toContain("file.ts");
    expect(out).not.toContain("/home");
    // Trailing context after a colon separator stays (colon is not a
    // path char), proving the mask stopped at the real path boundary.
    const colon = sanitizeErrorMessage(
      "open /home/user/My Projects/x/file.ts: no such file",
    );
    expect(colon).toContain("<path>");
    expect(colon).not.toContain("My Projects");
    expect(colon).not.toContain("file.ts");
    expect(colon).toContain("no such file");
  });

  it("L5: normal (space-free) absolute paths still mask as before", () => {
    // Unix absolute path — regression guard.
    const u = sanitizeErrorMessage("failed to open /tmp/a=b/c+d/x");
    expect(u).toContain("<path>");
    expect(u).not.toContain("/tmp/a=b");
    // Windows drive path — regression guard.
    expect(sanitizeErrorMessage("bad path C:\\Users\\tom\\docs")).toContain(
      "<path>",
    );
    // A single relative slash (a/b) is NOT a path — unchanged.
    expect(sanitizeErrorMessage("ratio is a/b")).toBe("ratio is a/b");
  });
});
