// Per-process "human wait" marker: records which tool calls of THIS process
// are currently blocked on a HUMAN (an interactive confirm prompt), so
// extensions that cannot see the prompt themselves (tool-timeout,
// concurrency) can tell "this call is waiting on a human" and stop counting
// limits against it.
//
// WHY A FILE: pi loads each extension through its own jiti instance with
// moduleCache:false, so in-memory state in a _shared module is per-extension
// (the concurrency slot pool and the pending-prompt outbox are files for the
// same reason). The marker is named after its owning pid, so exactly one
// process writes it and readers only ever read THEIR OWN file — no lock
// needed, no cross-process mutation. A crashed owner leaves a stale file;
// writers lazily reap dead-pid files (the same liveness rule as the
// concurrency dead-pid reaper).
//
// FAIL-SAFE CONTRACT: every export never throws. A marker hiccup must never
// change gate/timeout/concurrency behavior — the worst case is a limit being
// consumed as if no human wait were in progress (exactly today's behavior).
//
// Shipped as plain `.mjs` (types in the sibling `.d.mts`) like the other
// _shared modules. No pi runtime imports here: unit-testable and cheap.

import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";

const MARKER_PREFIX = "little-coder-human-wait-";
const MARKER_SUFFIX = ".json";
// A live process rewrites its marker on every begin/end, so a marker this
// old can only belong to a crashed owner — reap it even if its pid happens
// to be live (pid recycling) or the liveness check is unreliable.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** @param {number} [pid] */
function markerPath(pid = process.pid) {
  return join(getAgentDir(), `${MARKER_PREFIX}${pid}${MARKER_SUFFIX}`);
}

/**
 * Liveness probe (signal 0 — never delivers). A recycled pid counts as dead
 * only when it cannot even be probed; EPERM means "alive but owned by
 * someone else".
 * @param {number} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

/**
 * Read the human-wait marker for THIS process.
 * @returns {{pid: number, waitIds: string[], startedAt: number} | null}
 *   null when there is no active wait (or the file is missing/malformed/
 *   not ours — never throws).
 */
export function readHumanWaits() {
  try {
    const path = markerPath();
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.pid !== "number" || raw.pid !== process.pid) return null;
    if (!Array.isArray(raw.waitIds)) return null;
    const waitIds = raw.waitIds.filter(
      (w) => typeof w === "string" && w !== "",
    );
    const startedAt = typeof raw.startedAt === "number" ? raw.startedAt : 0;
    if (Date.now() - startedAt > MAX_AGE_MS) return null;
    return { pid: raw.pid, waitIds, startedAt };
  } catch {
    return null;
  }
}

/**
 * Best-effort reap of markers left by crashed owners (dead pid, or too old
 * to be live). Runs on every write; never throws; only ever touches files
 * it owns by prefix.
 */
function reapStaleMarkers() {
  try {
    const dir = getAgentDir();
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(MARKER_PREFIX) || !name.endsWith(MARKER_SUFFIX))
        continue;
      const pid = Number(
        name.slice(MARKER_PREFIX.length, -MARKER_SUFFIX.length),
      );
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      if (pidAlive(pid)) continue;
      try {
        unlinkSync(join(dir, name));
      } catch {
        // already gone — ignore
      }
    }
  } catch {
    // the agent dir may not exist yet — the marker simply cannot be written
  }
}

/**
 * @param {string[]} waitIds
 */
function writeMarker(waitIds) {
  try {
    const path = markerPath();
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ pid: process.pid, waitIds, startedAt: Date.now() }),
      "utf-8",
    );
    renameSync(tmp, path);
    reapStaleMarkers();
  } catch {
    // best-effort — a marker failure must never break the gate
  }
}

/**
 * Record that THIS process is blocked on a human for `waitId` (normally the
 * in-flight toolCallId). Multiple concurrent waits accumulate (parallel
 * tool calls in one turn); the marker is removed when the last ends.
 * @param {string} waitId
 */
export function beginHumanWait(waitId) {
  try {
    if (typeof waitId !== "string" || waitId === "") return;
    const current = readHumanWaits();
    const waitIds = new Set(current ? current.waitIds : []);
    waitIds.add(waitId);
    writeMarker([...waitIds]);
  } catch {
    // never throw
  }
}

/**
 * Clear `waitId` from THIS process's human waits.
 * @param {string} waitId
 */
export function endHumanWait(waitId) {
  try {
    if (typeof waitId !== "string" || waitId === "") return;
    const current = readHumanWaits();
    if (!current) return;
    const waitIds = current.waitIds.filter((w) => w !== waitId);
    if (waitIds.length === 0) {
      try {
        unlinkSync(markerPath());
      } catch {
        // already gone — ignore
      }
    } else {
      writeMarker(waitIds);
    }
  } catch {
    // never throw
  }
}

/**
 * True when THIS process currently has a human wait active for
 * `toolCallId` (its own marker file lists the id).
 * @param {string} toolCallId
 * @returns {boolean}
 */
export function humanWaitActiveFor(toolCallId) {
  try {
    if (typeof toolCallId !== "string" || toolCallId === "") return false;
    const marker = readHumanWaits();
    return marker !== null && marker.waitIds.includes(toolCallId);
  } catch {
    return false;
  }
}

/**
 * Test helper: drop THIS process's marker file (begin/end are the normal
 * paths; this simulates a crash that skipped the end).
 */
export function clearHumanWaitMarker() {
  try {
    unlinkSync(markerPath());
  } catch {
    // no marker — nothing to clear
  }
}
