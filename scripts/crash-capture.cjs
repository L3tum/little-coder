/**
 * Crash capture for the "little-coder randomly exits" investigation.
 *
 * Loaded by the launcher into the pi child (and inherited by subagent /
 * web-UI grandchildren, which all spread process.env) when
 * LITTLE_CODER_CRASH_CAPTURE=1. It registers FIRST (before pi's own
 * uncaughtException handler) and appends every uncaughtException,
 * unhandledRejection, signal, and the final exit code to
 * ~/.pi/agent/crash-capture.log with pid + timestamp, so the next random
 * exit yields the exact error + stack instead of one terminal flash.
 *
 * NOTE: registering an unhandledRejection listener suppresses Node's
 * default "reject → throw" escalation, so with capture ON an unhandled
 * rejection is logged and the process CONTINUES (the crash itself is
 * masked — the log is the artifact).
 *
 * Pure observation: no pi/little-coder behavior is modified beyond the
 * rejection-escalation masking above.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const LOG = path.join(
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  "crash-capture.log",
);

function ts() {
  return new Date().toISOString();
}

function log(kind, obj) {
  try {
    let body;
    if (obj instanceof Error) {
      body = `${obj.name || "Error"}: ${obj.message}\n${obj.stack || "(no stack)"}`;
    } else if (obj === undefined || obj === null) {
      body = String(obj);
    } else if (typeof obj === "string") {
      body = obj;
    } else {
      try {
        body = JSON.stringify(obj, null, 2);
      } catch {
        body = String(obj);
      }
    }
    fs.appendFileSync(
      LOG,
      `\n=== ${ts()} pid=${process.pid} kind=${kind} ===\n` +
        `argv: ${process.argv.slice(0, 3).join(" ")}\n` +
        `cwd: ${process.cwd()}\n` +
        `${body}\n`,
      "utf8",
    );
  } catch {
    // never disturb the process
  }
}

process.on("uncaughtException", (err) => {
  log("uncaughtException", err);
});

process.on("unhandledRejection", (reason) => {
  log("unhandledRejection", reason);
});

process.on("SIGTERM", () => log("SIGTERM", ""));
process.on("SIGHUP", () => log("SIGHUP", ""));

process.on("exit", (code) => {
  log(`exit code=${code}`, "");
});
