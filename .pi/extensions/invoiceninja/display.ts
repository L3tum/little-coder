/**
 * InvoiceNinja time tracking — time / format helpers for the footer
 * display (unit-tested through the extension's index.test.ts, which
 * re-exports them from ./index.ts).
 *
 * Mostly pure (no I/O), with ONE fs-reading crash-heal helper:
 * estimateLastActivityMs reads the session JSONL headers of the agent dir
 * (read-only, best-effort) to suggest a likely end time for a dangling
 * entry closed after a crash. It lives here rather than in index.ts
 * because its only consumer is the display path (the dangling-entry end
 * suggestion), and moving it out would add a module for one function.
 *
 * Time lands in the task's time_log: [[start, end, desc, billable], …]
 * (end = 0 → entry still running). Period totals are the CLOSED time_log
 * entries clamped to the period (today = local midnight, week = Monday
 * 00:00 local, month = 1st, overall = since the epoch). The in-progress
 * entry (end = 0) lands in time_log with its end time at stop; while the
 * extension owns the run the footer shows it live (base + local elapsed)
 * and it snaps to the server value at stop / next refresh — the live
 * extrapolation is purely local (no API traffic).
 */

import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { getAgentDir } from "../_shared/little-coder-settings.mjs";
import { isPlainObject, type Period } from "./config.ts";

/** Unix seconds at which the configured period began (local time; week = Monday). */
export function periodStartSec(
  period: Period,
  nowMs: number = Date.now(),
): number {
  if (period === "overall") return 0;
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  if (period === "week") {
    const day = d.getDay(); // 0 = Sunday … 6 = Saturday
    d.setDate(d.getDate() - ((day + 6) % 7));
  } else if (period === "month") {
    d.setDate(1);
  }
  return Math.floor(d.getTime() / 1000);
}

export type TimeLogEntry = readonly unknown[];

/** Parse a task's time_log (JSON string or array) into a safe entry list. */
export function parseTimeLog(raw: unknown): TimeLogEntry[] {
  let arr: unknown = raw;
  if (typeof raw === "string") {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (e): e is TimeLogEntry => Array.isArray(e) && e.length >= 2,
  );
}

/**
 * Total seconds of logged [start, end] intervals within [fromSec, nowSec]
 * (clamped). Running entries (end === 0) contribute 0; invalid or negative
 * intervals are ignored. A 5-minute slack is allowed for clock skew.
 */
export function sumPeriodSeconds(
  log: readonly TimeLogEntry[],
  fromSec: number,
  nowSec: number,
): number {
  let total = 0;
  for (const e of log) {
    const start = Number(e[0]);
    if (!Number.isFinite(start) || start <= 0) continue;
    if (e[1] === 0) continue; // still running
    const end = Number(e[1]);
    if (!Number.isFinite(end)) continue;
    const s = Math.max(start, fromSec);
    const t = Math.min(end, nowSec + 300);
    if (t > s) total += t - s;
  }
  return Math.max(0, Math.round(total));
}

/**
 * Live display seconds for the open (in-progress) run: local wall-clock
 * elapsed since the run started, clamped so a run spanning the period
 * boundary only counts from the period start (exact to the second —
 * floor of the elapsed, not of each endpoint). Purely local — the
 * authoritative server value re-snaps at stop / next refresh.
 */
export function liveRunSeconds(
  startedAtMs: number,
  nowMs: number = Date.now(),
  periodStart: number = 0,
): number {
  const effStartMs = Math.max(startedAtMs, periodStart * 1000);
  return Math.max(0, Math.floor((nowMs - effStartMs) / 1000));
}

/**
 * "1d 2h" / "2h 05m" / "45m" / "0m" — and when `live` (a run is being
 * extrapolated locally, see effectiveState) the seconds are included so
 * the footer ticks: "1h 05m 12s" / "45m 07s" / "0m 45s".
 */
export function fmtDuration(totalSec: number, live = false): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  if (d > 0) return live ? `${d}d ${h}h ${pad(m)}m` : `${d}d ${h}h`;
  if (h > 0) return live ? `${h}h ${pad(m)}m ${pad(s)}s` : `${h}h ${pad(m)}m`;
  return live ? `${m}m ${pad(s)}s` : `${m}m`;
}

export function formatMoney(amount: number, symbol: string): string {
  return `${symbol}${amount.toFixed(2)}`;
}

/**
 * Start timestamp (epoch seconds) of the most recent still-open time_log
 * entry (end === 0 / null), or null when there is none.
 */
export function openEntrySinceSec(raw: unknown): number | null {
  let since: number | null = null;
  for (const e of parseTimeLog(raw)) {
    if (e[1] !== 0 && e[1] !== null && e[1] !== undefined) continue;
    const start = Number(e[0]);
    if (!Number.isFinite(start) || start <= 0) continue;
    since = start;
  }
  return since;
}

/** First (header) line of a session JSONL file, or null. */
function sessionFirstLine(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const i = text.indexOf("\n");
    return i >= 0 ? text.slice(0, i) : text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

/**
 * Estimate when the last pi session in `cwd` actually ended (epoch ms):
 * the newest `<agent dir>/sessions/<sanitized cwd>/*.jsonl` file that
 * predates `beforeMs` by at least 30 s (so the just-started session's file
 * does not count) and whose header line confirms the cwd. Suggests the
 * likely real end time for a dangling entry closed after a crash.
 * Returns null when unknown.
 */
export function estimateLastActivityMs(
  cwd: string,
  beforeMs: number,
): number | null {
  let best: number | null = null;
  try {
    // Mirror pi's session-dir encoding EXACTLY (pi-coding-agent
    // dist/core/session-manager.js, getDefaultSessionDirPath):
    //   safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
    // i.e. double dashes at BOTH ends: /home/tom → "--home-tom--".
    // Do not "simplify" this — pi will not find the dir on drift.
    const safePath = `--${path
      .resolve(cwd)
      .replace(/^[/\\]/, "")
      .replace(/[/\\:]/g, "-")}--`;
    const dir = path.join(getAgentDir(), "sessions", safePath);
    if (!existsSync(dir)) return null;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);
      const st = statSync(file);
      if (st.mtimeMs >= beforeMs - 30_000) continue;
      const head = sessionFirstLine(file);
      if (!head) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(head);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed) || parsed["cwd"] !== cwd) continue;
      if (best === null || st.mtimeMs > best) best = st.mtimeMs;
    }
  } catch {
    return null;
  }
  return best;
}
