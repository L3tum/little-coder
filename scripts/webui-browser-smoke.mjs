#!/usr/bin/env node
// scripts/webui-browser-smoke.mjs — headless-Chromium smoke test for the
// web-UI dashboard (CI: `npm run webui:browser`). Drives a REAL
// startWebUiServer (port 0, 100 ms poll) in a real Chromium tab and proves the
// two core browser claims:
//
//   FLOW A (no password): the fleet list renders a member, clicking it opens
//   the tail pane which shows the session's history (MARKER-ALPHA), and a
//   freshly-appended entry (MARKER-LIVE) streams in over the live SSE `entry`
//   event — the core "live tail" claim.
//   FLOW B (password): with a v2 KDF credential record configured
//   ({v:2, salt, iter, hash} — the /web-ui-password record shape), the
//   initial ops 401, the page-level auth prompt appears, a WRONG password
//   triggers location.reload() and re-shows the prompt, and the RIGHT
//   password reloads into an authed view where the tail pane renders
//   MARKER-ALPHA and the prompt is gone. The browser drives the NEW client
//   scheme itself (stores the typed RAW password in sessionStorage, sends
//   it via the X-Web-UI-Password header; the server re-derives the PBKDF2
//   digest) — see postOp/showAuthPrompt in www/app.js.
//
// Hermetic: fleet state lives in a throwaway $PI_CODING_AGENT_DIR; the fleet
// "member" is a live dummy node process (the same spawnLiveDummy trick as
// scripts/webui-child-e2e.mjs) registered as an attached-TUI member with a
// real session JSONL.
//
// NOTE (plan deviation): the task brief said the member should be a "DEAD pid
// (spawn node -e 'process.exit(0)', wait exit)". That cannot work here — the
// server's fleet snapshot reaps dead pids (buildFleetSnapshot / normalizeState
// in _shared/webui-state.mjs both filter pidAlive), so a dead member would
// never render in the fleet list nor be tailable (the tail op requires a live
// fleet member). To honor the hard "MUST print RESULT: PASS" constraint I use
// the e2e's live-dummy trick instead (a long-lived `node -e` child kept alive
// for the run), which is the "same trick as the e2e" the brief also cites.
//
// Conventions mirrored from scripts/webui-child-e2e.mjs: pass/fail/log helpers
// with a `[browser]` prefix, an internal ~120 s unref'd wall-clock alarm that
// forces FAIL + exit 1, `finally` cleanup, and a final RESULT: PASS/FAIL line
// + exit code.
//
// Exit 0 = PASS (prints "RESULT: PASS"), 1 = FAIL.

// `document` and `sessionStorage` are not Node globals: the helpers below
// are serialized by Playwright and evaluated INSIDE the page (page.evaluate),
// so they only resolve at runtime in the browser. Declared for the linter.
/* global document, sessionStorage */

const GLOBAL_WALL_CLOCK_MS = 120_000;

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import {
  armAlarm,
  freshTmpDir,
  makeAgentDir,
  makeHarness,
  spawnProc,
  waitForSpawn,
} from "./_lib/webui-e2e.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "..", ".pi", "extensions", "webui", "server.mjs");

// Hermetic throwaway agent dir. Set BEFORE the server module is imported:
// getAgentDir() resolves $PI_CODING_AGENT_DIR, so the state file must land
// here, not in the real ~/.pi/agent. (getAgentDir reads it at call time, but
// the dynamic import below also guarantees the whole import chain loads after
// the env is set.)
const tmpAgent = makeAgentDir("lc-webui-smoke-agent-");
process.env.PI_CODING_AGENT_DIR = tmpAgent;

// Harness (shared lib): same `[browser]` tag / FAIL / PASS output as before.
const { log, fail, pass, isFailed } = makeHarness("[browser]");

// One JSONL line. This is the session entry shape the tail pane renders as
// visible text: `id` + `type: "message"` + `message{role, content}` where
// `content` is a plain STRING (see fleet-bridge.test.ts — content "hi" renders
// as text; a block array with a `type: "text"` block would work too, but a
// string is the minimal shape that reliably renders).
/** @param {Record<string, any>} o */
const line = (o) => JSON.stringify(o) + "\n";
/** @param {unknown} err */
const errorMessage = (err) =>
  err instanceof Error ? err.message : String(err);

async function main() {
  // Hard global wall-clock bound (unref'd so it never holds the loop open by
  // itself): even if every per-section timeout stacks up, the run must never
  // exceed this — the alarm forces a FAIL + exit.
  const globalAlarm = armAlarm(GLOBAL_WALL_CLOCK_MS, () => {
    fail(
      "global wall-clock bound (" +
        GLOBAL_WALL_CLOCK_MS / 1000 +
        " s) exceeded",
    );
    process.exit(1);
  });

  // Pin the diagnostic formatter used by both browser flows. In particular,
  // exercise the non-Error branch in the parent process (Playwright's page
  // callbacks run in Chromium and do not contribute Node coverage).
  const expectedError = new Error("expected browser-smoke diagnostic");
  if (
    errorMessage(expectedError) !== expectedError.message ||
    errorMessage("expected string diagnostic") !== "expected string diagnostic"
  ) {
    fail("errorMessage did not preserve expected diagnostics");
  } else {
    pass("errorMessage handles Error and non-Error diagnostics");
  }

  // Throwaway member cwd + a session JSONL with 3 entries, the last holding
  // the literal text MARKER-ALPHA (a 4th, MARKER-LIVE, is appended live in
  // FLOW A to prove the SSE tail).
  const tmp = freshTmpDir("lc-webui-smoke-");
  const memberCwd = join(tmp, "member");
  mkdirSync(memberCwd, { recursive: true });
  const sessionFile = join(memberCwd, "session.jsonl");
  writeFileSync(
    sessionFile,
    line({
      type: "message",
      id: "e1",
      message: { role: "user", content: "first message" },
    }) +
      line({
        type: "message",
        id: "e2",
        message: { role: "assistant", content: "second message" },
      }) +
      line({
        type: "message",
        id: "e3",
        message: { role: "user", content: "MARKER-ALPHA" },
      }),
  );

  const statePath = join(tmpAgent, "little-coder-webui.json");
  /** @param {Record<string, any>} doc */
  const writeState = (doc) => writeFileSync(statePath, JSON.stringify(doc));

  let dummy = null;
  let browser = null;
  let handleA = null;
  let handleB = null;
  let dummyPid;
  /** @type {string[]} */
  const pageErrors = [];
  /** @param {import("playwright").Page} page */
  const trackErrors = (page) =>
    page.on("pageerror", (err) =>
      pageErrors.push(String((err && err.message) || err)),
    );

  try {
    const { startWebUiServer } = await import(SERVER);
    const { chromium } = await import("playwright");

    // Live fleet-member pid (the e2e's spawnLiveDummy trick): a long-lived
    // node child kept alive for the whole run. 300 s comfortably outlives the
    // 120 s wall-clock bound, so the member is never reaped mid-run.
    dummy = spawnProc({
      cmd: process.execPath,
      args: ["-e", "setTimeout(() => {}, 300000)"],
      stdio: "ignore",
    });
    await waitForSpawn(dummy.proc);
    const spawnedPid = dummy.proc.pid;
    if (spawnedPid === undefined)
      throw new Error("fleet dummy did not receive a pid");
    dummyPid = spawnedPid;
    log("fleet member pid=" + dummyPid + " owner pid=" + process.pid);

    // Owner = this process; one attached-TUI member = the live dummy, pointing
    // at the session JSONL we just wrote.
    writeState({
      v: 1,
      owner: {
        pid: process.pid,
        startedAt: Date.now(),
        claimedAt: new Date().toISOString(),
      },
      members: [
        {
          pid: dummyPid,
          startedAt: Date.now(),
          cwd: memberCwd,
          sessionFile,
          sessionName: null,
          mode: "tui",
          ops: [],
        },
      ],
    });

    browser = await chromium.launch();
    // The wall renders one `article.card[data-pid]` per fleet member (the
    // round-8 CCTV-wall redesign replaced the old `tr[data-pid]` fleet
    // TABLE ROW — the card is what app.test.ts pins and what clicking
    // opens the tail pane for).
    const memberRow = '.card[data-pid="' + dummyPid + '"]';
    /** @param {string} marker */
    const entriesHas = (marker) =>
      document.getElementById("entries")?.innerText.includes(marker);

    // ── FLOW A: no password — history + live SSE tail ─────────────────────
    handleA = await startWebUiServer({ port: 0, pollMs: 100, tailPollMs: 100 });
    const baseA = "http://127.0.0.1:" + handleA.port;
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    trackErrors(pageA);

    await pageA.goto(baseA);
    await pageA.waitForSelector(memberRow, { timeout: 10000 });
    pass("fleet member card rendered (pid " + dummyPid + ")");

    // Click the fleet item → opens the tail pane → bounded history loads.
    await pageA.click(memberRow);
    await pageA.waitForFunction(entriesHas, "MARKER-ALPHA", { timeout: 10000 });
    pass("tail pane shows MARKER-ALPHA from history");

    // Live SSE claim: append a 4th entry → it must stream into the open pane
    // over the `entry` SSE event (≤8 s at a 100 ms tail poll).
    appendFileSync(
      sessionFile,
      line({
        type: "message",
        id: "e4",
        message: { role: "assistant", content: "MARKER-LIVE" },
      }),
    );
    await pageA.waitForFunction(entriesHas, "MARKER-LIVE", { timeout: 8000 });
    pass("live SSE streamed MARKER-LIVE into the open tail pane");

    if (await pageA.$("#authOverlay")) {
      fail("auth prompt unexpectedly visible in the no-password flow");
    } else {
      pass("no auth prompt in the no-password flow");
    }

    await ctxA.close();

    // ── FLOW B: password — 401 → prompt → wrong/reload → right/reload ─────
    handleA.close();
    handleA = null;
    const PASSWORD = "correct-horse-battery-9x";
    // v2 credential record — duplicates buildCredentialRecord in
    // .pi/extensions/webui/commands.ts (PBKDF2-SHA256, 100_000 iterations,
    // 32-byte random salt, 32-byte output, hex fields; that module is TS
    // and does not export the helper, so the derivation is mirrored here).
    // The server's passwordAuthOk verifies the RAW password (sent by the
    // browser in the X-Web-UI-Password header) re-derived against it.
    const WEBUI_KDF_ITER = 100_000;
    const salt = randomBytes(32).toString("hex");
    const hash = pbkdf2Sync(
      PASSWORD,
      Buffer.from(salt, "hex"),
      WEBUI_KDF_ITER,
      32,
      "sha256",
    ).toString("hex");
    const CREDENTIAL_RECORD = { v: 2, salt, iter: WEBUI_KDF_ITER, hash };
    handleB = await startWebUiServer({
      port: 0,
      pollMs: 100,
      tailPollMs: 100,
      getPasswordHash: () => CREDENTIAL_RECORD,
    });
    const baseB = "http://127.0.0.1:" + handleB.port;
    // A FRESH context: clean sessionStorage, so no token is carried over from
    // FLOW A and the initial ops 401 as required.
    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    trackErrors(pageB);
    const authInput = "#authOverlay input[type='password']";
    const authBtn = "#authOverlay button";

    await pageB.goto(baseB);
    // The initial ops (children poll / events) 401 → the page-level prompt.
    await pageB.waitForSelector("#authOverlay", {
      state: "visible",
      timeout: 10000,
    });
    pass("auth prompt shown on load (initial ops 401)");

    // A wrong password stays on the current page and shows an inline error.
    // The right password performs a one-shot header handshake, persists the
    // server cookie, then reloads so the fleet can sync with that cookie.
    await pageB.fill(authInput, "totally-wrong-pass");
    await pageB.click(authBtn);
    await pageB.waitForFunction(
      () =>
        document
          .querySelector("#authOverlay .auth-error")
          ?.textContent?.includes("wrong password"),
      undefined,
      { timeout: 10000 },
    );
    pass("wrong password → inline auth error without reload");

    await pageB.fill(authInput, PASSWORD);
    const reloadRight = pageB.waitForEvent("framenavigated", {
      predicate: (f) => f === pageB.mainFrame(),
      timeout: 15000,
    });
    await pageB.click(authBtn);
    await reloadRight;
    const storedPw = await pageB.evaluate(() =>
      sessionStorage.getItem("webuiAuthPassword"),
    );
    if (storedPw === null) pass("browser keeps no raw password in web storage");
    else fail("browser persisted the raw password: " + storedPw);
    // Member row rendering proves the (authed) fleet.update arrived.
    await pageB.waitForSelector(memberRow, { timeout: 10000 });
    if (await pageB.$("#authOverlay")) {
      fail("auth prompt still present after the correct password");
    } else {
      pass("auth prompt gone after the correct password");
    }
    // Re-open the tail pane: the authed tail must render the history.
    await pageB.click(memberRow);
    await pageB.waitForFunction(entriesHas, "MARKER-ALPHA", { timeout: 10000 });
    pass("MARKER-ALPHA visible in the authed tail pane");

    await ctxB.close();
  } catch (err) {
    fail("unexpected error: " + errorMessage(err));
  } finally {
    clearTimeout(globalAlarm);
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* already closed */
      }
    }
    if (handleA) {
      try {
        handleA.close();
      } catch {
        /* noop */
      }
    }
    if (handleB) {
      try {
        handleB.close();
      } catch {
        /* noop */
      }
    }
    if (dummy) {
      try {
        dummy.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    rmSync(tmp, { recursive: true, force: true });
    rmSync(tmpAgent, { recursive: true, force: true });
  }

  // Any pageerror in either flow is a FAIL.
  if (pageErrors.length) fail("page errors: " + pageErrors.join(" | "));
  else pass("no page errors in either flow");

  log(isFailed() ? "RESULT: FAIL" : "RESULT: PASS");
  process.exit(isFailed() ? 1 : 0);
}

main().catch((err) => {
  log("FATAL:", errorMessage(err));
  log("RESULT: FAIL");
  process.exit(1);
});
