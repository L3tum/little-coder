import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  utimesSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  estimateLastActivityMs,
  fmtDuration,
  formatMoney,
  liveRunSeconds,
  matchProjectForCwd,
  matchProjectOrClient,
  openEntrySinceSec,
  parseInvoiceNinjaConfig,
  parseTimeLog,
  periodStartSec,
  sumPeriodSeconds,
} from "./index.ts";
import type { ProjectMapEntry } from "./index.ts";
import invoiceninjaExtension from "./index.ts";
import { createMockPi, type MockPi } from "../_shared/test-mock.ts";
import { DELEGATION_TIMING_CHANNEL } from "../_shared/delegation-timing.ts";
import { until } from "../../../scripts/_lib/test-helpers.ts";

// ─────────────── pure helpers: config parsing ───────────────

describe("parseInvoiceNinjaConfig", () => {
  it("returns safe defaults for missing/invalid input", () => {
    const cfg = parseInvoiceNinjaConfig(null);
    // Opt-in: missing `enabled` means off.
    expect(cfg.enabled).toBe(false);
    expect(parseInvoiceNinjaConfig({ enabled: true }).enabled).toBe(true);
    // No built-in default: api_base must be set explicitly.
    expect(cfg.apiBase).toBeNull();
    expect(parseInvoiceNinjaConfig({ api_base: "   " }).apiBase).toBeNull();
    expect(cfg.apiKey).toBe("");
    expect(cfg.projects).toEqual({});
    expect(cfg.taskPrefix).toBe("AI");
    expect(cfg.period).toBe("today");
    expect(cfg.includeBilled).toBe(false);
  });

  it("parses a full config and normalizes api_base", () => {
    const cfg = parseInvoiceNinjaConfig({
      enabled: false,
      api_base: "https://in.example.com///",
      api_key: " tok ",
      projects: {
        "/repo": "Proj One",
        "  /other  ": "  Proj Two  ",
        "/bad": 42,
        "/skip": "",
      },
      task_prefix: " AGENT ",
      display: { period: "week", include_billed: true },
    });
    expect(cfg.enabled).toBe(false);
    expect(cfg.apiBase).toBe("https://in.example.com");
    expect(cfg.apiKey).toBe("tok");
    expect(cfg.projects).toEqual({ "/repo": "Proj One", "/other": "Proj Two" });
    expect(cfg.taskPrefix).toBe("AGENT");
    expect(cfg.period).toBe("week");
    expect(cfg.includeBilled).toBe(true);
  });

  it("falls back to defaults for invalid display.period", () => {
    expect(
      parseInvoiceNinjaConfig({ display: { period: "yesterday" } }).period,
    ).toBe("today");
    expect(parseInvoiceNinjaConfig({ display: "nope" }).period).toBe("today");
    expect(
      parseInvoiceNinjaConfig({ display: { period: "overall" } }).period,
    ).toBe("overall");
  });

  it("accepts client-qualified project entries", () => {
    const cfg = parseInvoiceNinjaConfig({
      projects: {
        "/a": { client: "C", project: "P" },
        "/b": { project: "Q" },
        "/c": { client: "only-client" },
        "/d": { client: "C2", project: "  spaced  " },
      },
    });
    expect(cfg.projects).toEqual({
      "/a": { client: "C", project: "P" },
      "/b": "Q",
      "/d": { client: "C2", project: "spaced" },
    });
  });

  it("parses display.label (default 'ai', trimmed, max 12 chars)", () => {
    expect(parseInvoiceNinjaConfig(null).label).toBe("ai");
    expect(parseInvoiceNinjaConfig({ display: { label: " IN " } }).label).toBe(
      "IN",
    );
    expect(
      parseInvoiceNinjaConfig({ display: { label: "0123456789abcd" } }).label,
    ).toBe("0123456789ab");
    expect(parseInvoiceNinjaConfig({ display: { label: 42 } }).label).toBe(
      "ai",
    );
    expect(parseInvoiceNinjaConfig({ display: { label: "   " } }).label).toBe(
      "ai",
    );
  });
});

// ─────────────── pure helpers: cwd → project matching ───────────────

describe("matchProjectForCwd", () => {
  const projects = {
    "/repo": "Repo Root",
    "/repo/packages": "Nested",
    "/other": "Other",
  };

  it("matches an exact cwd", () => {
    expect(matchProjectForCwd(projects, "/repo")).toEqual({
      key: "/repo",
      name: "Repo Root",
    });
  });

  it("matches a subdirectory via path prefix", () => {
    expect(matchProjectForCwd(projects, "/repo/packages/sub")).toEqual({
      key: "/repo/packages",
      name: "Nested",
    });
  });

  it("prefers the longest matching prefix", () => {
    expect(matchProjectForCwd(projects, "/repo/packages")).toEqual({
      key: "/repo/packages",
      name: "Nested",
    });
  });

  it("does not match a mere string prefix of a path segment", () => {
    expect(matchProjectForCwd(projects, "/repo-other")).toBeNull();
    expect(matchProjectForCwd(projects, "/other-place")).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(matchProjectForCwd(projects, "/unrelated")).toBeNull();
  });

  it("returns the client pin for qualified entries", () => {
    const qualified: Record<string, ProjectMapEntry> = {
      "/repo": { client: "Client One", project: "Proj One" },
    };
    expect(matchProjectForCwd(qualified, "/repo")).toEqual({
      key: "/repo",
      name: "Proj One",
      client: "Client One",
    });
  });
});

describe("matchProjectOrClient", () => {
  const P1 = { id: "P1", name: "Proj One", client_id: "C1" };
  const P2 = { id: "P2", name: "General", client_id: "C2" };
  const P3 = { id: "P3", name: "General 2", client_id: "C2" };
  const C1 = { id: "C1", name: "Client One" };
  const C2 = { id: "C2", name: "Client Two" };

  it("matches a project name case/space-insensitively", () => {
    expect(matchProjectOrClient([P1], [C1], "  PROJ ONE ")).toEqual({
      kind: "project",
      project: P1,
    });
  });

  it("resolves a client-qualified pin", () => {
    expect(
      matchProjectOrClient([P2, P3], [C2], "General 2", "Client Two"),
    ).toEqual({ kind: "project", project: P3 });
  });

  it("qualified pin: unknown client or unknown project → none", () => {
    expect(matchProjectOrClient([P2], [C2], "General", "Nobody")).toEqual({
      kind: "none",
    });
    expect(matchProjectOrClient([P2], [C2], "Other", "Client Two")).toEqual({
      kind: "none",
    });
  });

  it("falls back to a client that has exactly one project", () => {
    expect(matchProjectOrClient([P1, P2], [C1, C2], "Client Two")).toEqual({
      kind: "client-single",
      client: C2,
      project: P2,
    });
    // Case-insensitive client match too.
    expect(matchProjectOrClient([P1, P2], [C1, C2], "client two").kind).toBe(
      "client-single",
    );
  });

  it("a client with several projects → client-multi", () => {
    expect(matchProjectOrClient([P2, P3], [C2], "Client Two")).toEqual({
      kind: "client-multi",
      client: C2,
      projects: [P2, P3],
    });
  });

  it("no project or client match → none", () => {
    expect(matchProjectOrClient([P1], [C1], "Nobody")).toEqual({
      kind: "none",
    });
  });
});

// ─────────────── pure helpers: periods and time_log ───────────────

describe("periodStartSec", () => {
  // 2026-01-15 is a Thursday; 2026-01-18 is a Sunday; 2026-01-12 a Monday.
  const thu = new Date(2026, 0, 15, 12, 0, 0).getTime();
  const sun = new Date(2026, 0, 18, 9, 30, 0).getTime();

  it("today = local midnight", () => {
    expect(periodStartSec("today", thu)).toBe(
      new Date(2026, 0, 15).getTime() / 1000,
    );
  });

  it("week = Monday 00:00 (Sunday belongs to the previous Monday)", () => {
    const monday = new Date(2026, 0, 12).getTime() / 1000;
    expect(periodStartSec("week", thu)).toBe(monday);
    expect(periodStartSec("week", sun)).toBe(monday);
  });

  it("month = first of month 00:00", () => {
    expect(periodStartSec("month", thu)).toBe(
      new Date(2026, 0, 1).getTime() / 1000,
    );
  });

  it("overall = 0 (no lower bound)", () => {
    expect(periodStartSec("overall", thu)).toBe(0);
  });
});

describe("parseTimeLog", () => {
  it("parses the JSON-string form and keeps arrays", () => {
    expect(parseTimeLog('[[1,2,"a",true],[3,0]]')).toEqual([
      [1, 2, "a", true],
      [3, 0],
    ]);
    expect(
      parseTimeLog([
        [1, 2],
        [3, 0],
      ]),
    ).toEqual([
      [1, 2],
      [3, 0],
    ]);
  });

  it("drops malformed entries and input", () => {
    expect(parseTimeLog("not json")).toEqual([]);
    expect(parseTimeLog(null)).toEqual([]);
    expect(parseTimeLog([{ a: 1 }, 5, [1, 2], [9]])).toEqual([[1, 2]]);
  });
});

describe("sumPeriodSeconds", () => {
  const now = 1_000_000;
  const from = 900_000;

  it("sums entries fully inside the period", () => {
    expect(sumPeriodSeconds([[950_000, 960_000]], from, now)).toBe(10_000);
  });

  it("clamps entries against the period bounds", () => {
    // starts before the period, ends inside
    expect(sumPeriodSeconds([[800_000, 910_000]], from, now)).toBe(10_000);
    // starts inside, ends up to 5 min in the future (clock-skew slack)
    expect(sumPeriodSeconds([[999_000, 1_000_400]], from, now)).toBe(1_300);
    // ends far in the future → clamped to now + 5 min
    expect(sumPeriodSeconds([[999_000, 1_100_000]], from, now)).toBe(1_300);
  });

  it("ignores running entries (end === 0) and malformed data", () => {
    expect(sumPeriodSeconds([[950_000, 0]], from, now)).toBe(0);
    expect(
      sumPeriodSeconds(
        [
          ["a", "b"],
          [950_000, -5],
          [1, 2, 3, 4],
        ],
        from,
        now,
      ),
    ).toBe(0);
  });

  it("supports overall (from = 0)", () => {
    expect(sumPeriodSeconds([[50_000, 60_000]], 0, now)).toBe(10_000);
  });
});

describe("liveRunSeconds", () => {
  const nowSec = 1_000_000;
  const nowMs = nowSec * 1000;

  it("is the local wall-clock elapsed since the run started", () => {
    expect(liveRunSeconds(nowMs - 120_000, nowMs)).toBe(120);
    expect(liveRunSeconds(nowMs - 500, nowMs)).toBe(0); // partial second
  });

  it("clamps a run spanning the period boundary to the period start", () => {
    const periodStart = nowSec - 100;
    // Started 500 s ago, but the period only began 100 s ago.
    expect(liveRunSeconds(nowMs - 500_000, nowMs, periodStart)).toBe(100);
    // Overall period: no clamping.
    expect(liveRunSeconds(nowMs - 1_000_000, nowMs, 0)).toBe(1_000);
  });

  it("never goes negative and floors partial seconds", () => {
    expect(liveRunSeconds(nowMs + 60_000, nowMs)).toBe(0);
    expect(liveRunSeconds(nowMs - 1_999, nowMs)).toBe(1);
  });
});

describe("fmtDuration", () => {
  it("formats minutes, hours and days", () => {
    expect(fmtDuration(0)).toBe("0m");
    expect(fmtDuration(59)).toBe("0m");
    expect(fmtDuration(60)).toBe("1m");
    expect(fmtDuration(65 * 60)).toBe("1h 05m");
    expect(fmtDuration(86_400 + 7_200)).toBe("1d 2h");
    expect(fmtDuration(-5)).toBe("0m");
  });

  it("appends seconds when live so the footer ticks", () => {
    expect(fmtDuration(3600 + 12, true)).toBe("1h 00m 12s");
    expect(fmtDuration(65, true)).toBe("1m 05s");
    expect(fmtDuration(45, true)).toBe("0m 45s");
    expect(fmtDuration(86_400 + 7_200, true)).toBe("1d 2h 00m");
    // Non-live rendering is unchanged.
    expect(fmtDuration(3612)).toBe("1h 00m");
    expect(fmtDuration(65)).toBe("1m");
    expect(fmtDuration(45)).toBe("0m");
  });
});

describe("formatMoney", () => {
  it("formats with symbol and two decimals", () => {
    expect(formatMoney(89.5, "€")).toBe("€89.50");
    expect(formatMoney(5, "")).toBe("5.00");
  });
});

describe("openEntrySinceSec", () => {
  it("finds the most recent still-open entry (end === 0 / null)", () => {
    expect(
      openEntrySinceSec(
        JSON.stringify([
          [100, 200, "a"],
          [300, 0],
        ]),
      ),
    ).toBe(300);
    expect(
      openEntrySinceSec([
        [1, 2],
        [5, 0],
        [9, 0],
      ]),
    ).toBe(9);
    expect(
      openEntrySinceSec([
        [1, 2],
        [5, null],
      ]),
    ).toBe(5);
  });

  it("returns null when nothing is open or input is bad", () => {
    expect(openEntrySinceSec([[1, 2]])).toBeNull();
    expect(openEntrySinceSec("nope")).toBeNull();
    expect(openEntrySinceSec(null)).toBeNull();
    expect(openEntrySinceSec([1, 2, 3])).toBeNull();
  });

  it("skips malformed entries", () => {
    expect(
      openEntrySinceSec([
        ["x", 0],
        [4, 0],
      ]),
    ).toBe(4);
  });
});

/**
 * The session-dir name pi derives from a cwd — mirrors pi-coding-agent
 * dist/core/session-manager.js getDefaultSessionDirPath (double dashes at
 * both ends). Kept here so tests and the extension cannot drift.
 */
function piSessionDirName(cwd: string): string {
  return `--${resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-")}--`;
}

describe("estimateLastActivityMs", () => {
  let agentDir: string;
  let oldAgentDir: string | undefined;
  const cwd = "/tmp/repo-est";

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "in-ai-est-"));
    oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  });

  function putSession(fileCwd: string, mtimeMs: number): string {
    const dir = join(agentDir, "sessions", piSessionDirName(cwd));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `s-${Math.random().toString(36).slice(2)}.jsonl`);
    writeFileSync(
      file,
      JSON.stringify({ type: "session", version: 3, cwd: fileCwd }) + "\n",
    );
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return file;
  }

  it("returns the newest qualifying session mtime", () => {
    const before = Date.now();
    putSession(cwd, before - 3_600_000);
    putSession(cwd, before - 60_000);
    const est = estimateLastActivityMs(cwd, before);
    expect(est).not.toBeNull();
    expect(Math.abs(est! - (before - 60_000))).toBeLessThan(2_000);
  });

  it("ignores other cwds, too-fresh files and malformed headers", () => {
    const before = Date.now();
    putSession("/other", before - 60_000);
    putSession(cwd, before - 5_000); // too fresh (< 30 s guard)
    const file = putSession(cwd, before - 3_600_000);
    writeFileSync(file, "not json\n");
    expect(estimateLastActivityMs(cwd, before)).toBeNull();
  });

  it("returns null when the sessions dir does not exist", () => {
    expect(estimateLastActivityMs(cwd, Date.now())).toBeNull();
  });

  it("pins pi's session-dir encoding: cwd /home/tom → --home-tom--", () => {
    const before = Date.now();
    const dir = join(agentDir, "sessions", "--home-tom--");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "pin.jsonl");
    writeFileSync(
      file,
      JSON.stringify({ type: "session", version: 3, cwd: "/home/tom" }) + "\n",
    );
    const t = (before - 3_600_000) / 1000;
    utimesSync(file, t, t);
    expect(estimateLastActivityMs("/home/tom", before)).not.toBeNull();
  });
});

// ─────────────── event flow (mocked IN v5 API) ───────────────

const FAKE_BASE = "https://in.example.com";
const TASK_TIME_SEC = 3_600; // the pre-logged entry is exactly one hour

function makeMockCtx(cwd: string) {
  const setStatus = vi.fn();
  const notify = vi.fn();
  return {
    cwd,
    hasUI: true,
    ui: { setStatus, notify },
    // keep the raw spies for assertions
    _setStatus: setStatus,
    _notify: notify,
  };
}

async function waitFor(
  cond: () => boolean,
  ms = 3_000,
  what = "InvoiceNinja mock condition",
): Promise<void> {
  await until(what, cond, { timeoutMs: ms });
}

/**
 * Quiescence drain: poll until the recorded-call list stops growing for a
 * quiet window, i.e. every fired (fire-and-forget) handler and
 * op-chain promise has settled. The session_shutdown path is
 * fire-and-forget, so assertions about its bulk actions must await this.
 */
async function waitForIdle(
  getLen: () => number,
  quietMs = 100,
  timeoutMs = 3_000,
): Promise<void> {
  let lastLen = getLen();
  let stableSince = Date.now();
  await until(
    "fire-and-forget calls to quiesce (recorded-call list stops growing)",
    () => {
      const len = getLen();
      if (len !== lastLen) {
        lastLen = len;
        stableSince = Date.now();
      }
      return Date.now() - stableSince >= quietMs;
    },
    { timeoutMs, intervalMs: 10 },
  );
}

describe("event flow", () => {
  let agentDir: string;
  let pkgRoot: string;
  let projCwd: string;
  let oldAgentDir: string | undefined;
  let oldPkgRoot: string | undefined;
  let oldInKey: string | undefined;
  let oldInBase: string | undefined;
  let oldSubagent: string | undefined;
  let oldSubagentDepth: string | undefined;

  /** Recorded IN API calls. */
  let calls: Array<{ method: string; path: string; body?: unknown }>;
  let taskRunning: boolean;
  let timeLogOverride: string | null;
  let tasks: Array<Record<string, unknown>>;
  let networkDown: boolean;
  let authFail: boolean;
  let twoPages: boolean;
  /** Count of POST /tasks/bulk calls that should fail with `bulkFailStatus`. */
  let bulkFailures: number;
  /** HTTP status used for the simulated POST /tasks/bulk failures. */
  let bulkFailStatus: number;
  /** When true, every POST /tasks/bulk fails with `bulkFailStatus` (never recovers). */
  let bulkFailForever: boolean;
  /** Artificial latency (ms) applied to POST /tasks/bulk calls. */
  let bulkDelayMs: number;
  let mockProjects: Array<Record<string, unknown>>;
  let mockClients: Array<Record<string, unknown>>;
  let clientsDown: boolean;
  /** Bare object returned by GET /clients/{id} (null → {}). */
  let clientShow: Record<string, unknown> | null;

  const mockClient = { id: "C1", name: "Client One", currency_id: 2 };
  const mockProject = { id: "P1", name: "Proj One", task_rate: 50 };
  const mockProjectRow = {
    id: "P1",
    name: "Proj One",
    is_deleted: false,
    task_rate: 50,
    client_id: "C1",
  };

  function baseTask(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      id: "T1",
      description: "AI",
      rate: 0,
      is_running: false,
      invoice_id: null,
      project_id: "P1",
      client_id: "C1",
      time_log: JSON.stringify([
        [nowSec - TASK_TIME_SEC, nowSec, "work", true],
      ]),
      client: mockClient,
      project: mockProject,
      ...overrides,
    };
  }

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "in-ai-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "in-ai-pkg-"));
    projCwd = mkdtempSync(join(tmpdir(), "in-ai-repo-"));
    oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    oldPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
    oldInKey = process.env.IN_AI_API_KEY;
    oldInBase = process.env.IN_API_BASE;
    oldSubagent = process.env.LITTLE_CODER_SUBAGENT;
    oldSubagentDepth = process.env.PI_SUBAGENT_DEPTH;
    taskRunning = false;
    timeLogOverride = null;
    networkDown = false;
    authFail = false;
    twoPages = false;
    bulkFailures = 0;
    bulkFailStatus = 500;
    bulkFailForever = false;
    bulkDelayMs = 0;
    calls = [];
    tasks = [baseTask()];
    mockProjects = [mockProjectRow];
    mockClients = [mockClient];
    clientsDown = false;
    clientShow = null;

    const settings = {
      little_coder: {
        invoiceninja: {
          enabled: true,
          api_base: FAKE_BASE,
          api_key: "test-token",
          projects: { [projCwd]: "Proj One" },
          task_prefix: "AI",
          display: { period: "overall", include_billed: false },
        },
      },
    };
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    // Isolate the pkg scope: a fresh empty dir, so the repository's own
    // .pi/settings.json can never change suite behavior.
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    // Credentials must come from the (user-scope) settings, not the env.
    delete process.env.IN_AI_API_KEY;
    delete process.env.IN_API_BASE;
    // This suite emulates a plain (non-subagent) pi process.
    delete process.env.LITTLE_CODER_SUBAGENT;
    delete process.env.PI_SUBAGENT_DEPTH;

    const json = (obj: unknown) => ({
      ok: true,
      status: 200,
      json: async () => obj,
      text: async () => JSON.stringify(obj),
    });
    const notFound = () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
      text: async () => "not found",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        const method = String(init?.method ?? "GET").toUpperCase();
        const path = u.replace(`${FAKE_BASE}/api/v1`, "");
        calls.push({
          method,
          path,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (networkDown) throw new Error("network down");
        if (authFail) {
          return {
            ok: false,
            status: 403,
            json: async () => ({}),
            text: async () => "forbidden",
          };
        }
        if (method === "GET" && path.startsWith("/projects")) {
          return json({
            data: mockProjects,
            meta: { pagination: { total_pages: 1 } },
          });
        }
        if (method === "GET" && /^\/clients\/[^/?]+$/.test(path)) {
          // Client SHOW (the currency backfill hot path) — bare object.
          return json(clientShow ?? {});
        }
        if (method === "GET" && path.startsWith("/clients")) {
          if (clientsDown) throw new Error("clients endpoint down");
          return json({
            data: mockClients,
            meta: { pagination: { total_pages: 1 } },
          });
        }
        if (method === "GET" && /^\/tasks\/[^/?]+$/.test(path)) {
          // Single-task show (the hot path) — bare object, 404 when gone.
          const t = tasks.find((x) => x.id === path.slice("/tasks/".length));
          if (!t) return notFound();
          const running = t.id === "T1" ? taskRunning : Boolean(t.is_running);
          return json({
            ...t,
            is_running: running,
            time_log: timeLogOverride ?? t.time_log,
          });
        }
        if (method === "GET" && path.startsWith("/tasks")) {
          const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
          const projFilter = decodeURIComponent(
            /[?&]project_tasks=([^&]+)/.exec(path)?.[1] ?? "",
          );
          let items = projFilter
            ? tasks.filter((t) => t.project_id === projFilter)
            : tasks;
          if (twoPages) items = page === 1 ? items.slice(0, 1) : items.slice(1);
          return json({
            data: items,
            meta: { pagination: { total_pages: twoPages ? 2 : 1 } },
          });
        }
        if (method === "GET" && path.startsWith("/statics")) {
          return json({ currencies: [{ id: 2, symbol: "€" }] });
        }
        if (method === "POST" && path === "/tasks/bulk") {
          if (bulkDelayMs > 0) {
            await new Promise((r) => setTimeout(r, bulkDelayMs));
          }
          if (bulkFailForever || bulkFailures > 0) {
            if (!bulkFailForever) bulkFailures--;
            return {
              ok: false,
              status: bulkFailStatus,
              json: async () => ({}),
              text: async () => "server error",
            };
          }
          return json({ data: [] });
        }
        if (method === "POST" && path === "/tasks/create") {
          const body = (init?.body ? JSON.parse(String(init.body)) : {}) as {
            description?: string;
          };
          const desc = body.description ?? "AI";
          const existing = tasks.find(
            (t) =>
              (((t.description ?? "") as any).trim as any)().toLowerCase() ===
              desc.trim().toLowerCase(),
          );
          if (existing) return json({ id: existing.id });
          const created = baseTask({
            id: `T${tasks.length + 1}`,
            description: desc,
            time_log: "[]",
          });
          tasks.push(created);
          return json({ id: created.id });
        }
        return json({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projCwd, { recursive: true, force: true });
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = oldPkgRoot;
    if (oldInKey === undefined) delete process.env.IN_AI_API_KEY;
    else process.env.IN_AI_API_KEY = oldInKey;
    if (oldInBase === undefined) delete process.env.IN_API_BASE;
    else process.env.IN_API_BASE = oldInBase;
    if (oldSubagent === undefined) delete process.env.LITTLE_CODER_SUBAGENT;
    else process.env.LITTLE_CODER_SUBAGENT = oldSubagent;
    if (oldSubagentDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
    else process.env.PI_SUBAGENT_DEPTH = oldSubagentDepth;
  });

  function bulkActions() {
    return calls
      .filter((c) => c.method === "POST" && c.path === "/tasks/bulk")
      .map((c) => c.body as { action?: string; ids?: string[] } | undefined);
  }

  const ANSI_RE = /\u001b\[[0-9;]*m/g;

  function stripAnsi(s: string): string {
    return s.replace(ANSI_RE, "");
  }

  /** VISIBLE (ANSI-stripped) footer texts — the color is asserted
   * separately via rawFooterTexts, so existing assertions keep
   * matching the plain text. */
  function footerTexts(ctx: ReturnType<typeof makeMockCtx>): string[] {
    return ctx._setStatus.mock.calls
      .map((c) => c[1])
      .filter((t): t is string => typeof t === "string")
      .map(stripAnsi);
  }

  /** Raw (ANSI-coloured) footer texts — for asserting the status color. */
  function rawFooterTexts(ctx: ReturnType<typeof makeMockCtx>): string[] {
    return ctx._setStatus.mock.calls
      .map((c) => c[1])
      .filter((t): t is string => typeof t === "string");
  }

  function commandHandler(pi: Parameters<typeof invoiceninjaExtension>[0]) {
    const reg = (
      pi.registerCommand as unknown as {
        mock: {
          calls: Array<
            [
              string,
              { handler: (args: string, ctx?: unknown) => Promise<void> },
            ]
          >;
        };
      }
    ).mock.calls[0];
    if (reg?.[0] !== "invoiceninja")
      throw new Error("invoiceninja command not registered");
    return reg[1].handler;
  }

  function notifyMessages(ctx: ReturnType<typeof makeMockCtx>): string[] {
    return ctx._notify.mock.calls.map((c) => String(c[0]));
  }

  function fire(
    handlers: Record<string, Array<(e: unknown, ctx: unknown) => void>>,
    event: string,
    ctx: unknown,
    extra?: Record<string, unknown>,
  ): Promise<void[]> {
    return Promise.all(
      (handlers[event] ?? []).map((h) =>
        Promise.resolve(h({ type: event, ...extra }, ctx)),
      ),
    );
  }

  it("starts the task on agent_start, stops on agent_settled, shows the total", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);

    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    const start = bulkActions().find((b) => b?.action === "start");
    expect(start?.ids).toEqual(["T1"]);

    // The footer shows the tracked total (1h × project rate 50 → €50.00)
    // in the strict live format (spinner + seconds + cost) while the run
    // is active.
    await waitFor(() =>
      footerTexts(ctx).some((t) =>
        /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai 1h \d{2}m \d{2}s \(€50\.\d{2}\)/.test(t),
      ),
    );

    // LIVE: while the run is active the displayed time/cost extrapolates
    // from the local start clock (500 ms footer tick, no API traffic) —
    // within a couple of seconds it must move beyond the static base
    // (seconds > 00 or cost > €50.00).
    await waitFor(() =>
      footerTexts(ctx).some((t) => {
        const m =
          /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai 1h \d{2}m (?:(\d{2})s )?\(?€\d+\.(\d{2})\)?/.exec(t);
        return !!m && (m[1] !== "00" || m[2] !== "00");
      }),
    );

    // The footer renders under the "store-ai" key (sorts after `store`).
    expect(ctx._setStatus.mock.calls[0]?.[0]).toBe("store-ai");

    await fire(handlers, "agent_settled", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

    // After settling the spinner is gone but the total remains.
    await waitFor(() =>
      footerTexts(ctx).some((t) => /^ai 1h 00m \(€50\.00\)$/.test(t)),
    );

    // Start/stop no longer spam notifications — the footer spinner
    // carries the state.
    expect(
      notifyMessages(ctx).filter((m) => /tracking (started|stopped)/.test(m)),
    ).toEqual([]);

    await fire(handlers, "session_shutdown", ctx);
    // Drain the fire-and-forget shutdown op, then assert the FULL recorded
    // sequence: exactly one start and one stop (no duplicate stop from the
    // remembered task id after the settled-stop already cleared tracking).
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
  });

  it("session replacement while safeResolve is in flight does not crash the process (stale ctx)", async () => {
    // Regression: pi registers NO unhandledRejection handler, so an
    // unhandled rejection escalates to uncaughtException and the whole
    // little-coder process exits ("pi exiting due to uncaughtException:
    // Error: This extension ctx is stale after session replacement or
    // reload..."). The startRunTimer IIFE awaits safeResolve (network)
    // and re-reads ctx getters after the gap; a /clear, tree switch or
    // /resume in that window invalidates the captured ctx. The IIFE must
    // swallow the stale-ctx throw — billing is best-effort.
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);

      // A ctx that goes STALE on demand — mirroring pi's real ctx
      // getters, which call assertActive() and throw "stale after
      // session replacement" once the runner is invalidated (dispose
      // runs right after session_shutdown).
      let stale = false;
      const staleErr = () =>
        new Error(
          "This extension ctx is stale after session replacement or reload.",
        );
      const ctx = {
        get cwd() {
          if (stale) throw staleErr();
          return projCwd;
        },
        get hasUI() {
          if (stale) throw staleErr();
          return true;
        },
        ui: { setStatus: vi.fn(), notify: vi.fn() },
      };

      await fire(handlers, "session_start", ctx);
      await fire(handlers, "agent_start", ctx);

      // The startRunTimer IIFE is now awaiting safeResolve — proven by
      // the resolution's first API traffic. While it is in flight,
      // simulate the session replacement: the old runner is invalidated.
      await waitFor(() => calls.some((c) => c.path.includes("projects")));
      stale = true;

      // Let every in-flight IIFE resume against the stale ctx, finish
      // (or die in) the remaining ops, and settle. The extra tick lets
      // a would-be unhandled rejection surface as a process event.
      await waitForIdle(() => calls.length);
      await new Promise((r) => setTimeout(r, 250));

      // Pre-fix: the IIFE re-reads ctx getters (ctx.cwd / applyStatus /
      // notifyOnce) after the await and the stale-ctx throw escapes as
      // an UNHANDLED REJECTION — fatal in the real process. Post-fix:
      // swallowed; no rejection of any kind may escape.
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("a transiently failing start is retried and eventually opens the entry", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    // The FIRST bulk start fails (5xx → transient → retried), the second
    // succeeds.
    bulkFailures = 1;

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);

    // Both attempts land on the wire (attempt 2 after the 500 ms backoff),
    // and the entry ends up started.
    await waitFor(
      () => bulkActions().filter((b) => b?.action === "start").length >= 2,
    );
    await waitFor(() =>
      footerTexts(ctx).some((t) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai/.test(t)),
    );

    await fire(handlers, "agent_settled", ctx);
    await fire(handlers, "session_shutdown", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual([
      "start",
      "start",
      "stop",
    ]);
  });

  it("a transiently failing stop is retried and eventually closes the entry", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    // The FIRST bulk stop fails (5xx → transient → retried), the second
    // succeeds — the remembered task id is only cleared on SUCCESS, so a
    // permanently failing stop would also be re-issued by the next stop.
    bulkFailures = 1;

    await fire(handlers, "agent_settled", ctx);
    await waitFor(
      () => bulkActions().filter((b) => b?.action === "stop").length >= 2,
    );
    // No error notification: the retry healed it.
    expect(notifyMessages(ctx).some((m) => /stop failed/.test(m))).toBe(false);

    await fire(handlers, "session_shutdown", ctx);
    await waitForIdle(() => bulkActions().length);
    // Exactly two stops (the retried pair) — the shutdown stop is a no-op
    // because the successful retry already cleared the remembered id.
    expect(bulkActions().map((b) => b?.action)).toEqual([
      "start",
      "stop",
      "stop",
    ]);
  });

  it("a rate-limited (429) start is retried and eventually opens the entry", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    // 429 is transient (the server says "try again") — the first bulk
    // start is rate-limited, the second succeeds.
    bulkFailStatus = 429;
    bulkFailures = 1;

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);

    await waitFor(
      () => bulkActions().filter((b) => b?.action === "start").length >= 2,
    );
    await waitFor(() =>
      footerTexts(ctx).some((t) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai/.test(t)),
    );

    await fire(handlers, "agent_settled", ctx);
    await fire(handlers, "session_shutdown", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual([
      "start",
      "start",
      "stop",
    ]);
  });

  it("a deterministic 4xx start is NOT retried — it surfaces immediately", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    // 403 is deterministic (auth/permission) — retrying will not heal it,
    // so the start must give up after ONE attempt and notify.
    bulkFailStatus = 403;
    bulkFailures = 1;

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);

    await waitFor(() =>
      notifyMessages(ctx).some((m) => /start failed/.test(m)),
    );
    // No spinner: the entry never opened.
    await new Promise((r) => setTimeout(r, 600));
    expect(bulkActions().filter((b) => b?.action === "start").length).toBe(1);
    expect(footerTexts(ctx).some((t) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai/.test(t))).toBe(false);

    // The remembered task id is kept: the settle stop still re-issues a
    // stop for the (possibly dangling) entry, and it succeeds — clearing
    // the id so the shutdown stop is a no-op.
    await fire(handlers, "agent_settled", ctx);
    await fire(handlers, "session_shutdown", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
  });

  it("a stop queued at session_shutdown reaches the API even when the ctx goes stale behind it", async () => {
    // The core "running timer that's supposed to stop" case: the start op
    // is in flight on the serialized op chain when /clear lands;
    // session_shutdown (ctx still LIVE at handler time) queues the stop
    // BEHIND the start op; the runner is then invalidated (ctx → stale).
    // The stop op must still execute its API stop — the display side
    // (setSpinner → applyStatus → ctx.hasUI) is now stale-tolerant.
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);

      let stale = false;
      const staleErr = () =>
        new Error(
          "This extension ctx is stale after session replacement or reload.",
        );
      const ctx = {
        get cwd() {
          if (stale) throw staleErr();
          return projCwd;
        },
        get hasUI() {
          if (stale) throw staleErr();
          return true;
        },
        ui: { setStatus: vi.fn(), notify: vi.fn() },
      };

      // Keep the start op's bulk call in flight so the shutdown-queued
      // stop op cannot overtake it.
      bulkDelayMs = 200;

      await fire(handlers, "session_start", ctx);
      await fire(handlers, "agent_start", ctx);
      // The start op must have COMMITTED its API start (resolve done,
      // bulk start on the wire — lastStartTaskId set) before the clear:
      // otherwise the start IIFE would see runActive=false at its
      // re-check and correctly never open the entry at all.
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));
      await fire(handlers, "session_shutdown", ctx); // live ctx, stop queued
      stale = true; // runner invalidated right after shutdown

      // The stop op runs against the stale ctx — but the API stop lands.
      await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
      await waitForIdle(() => bulkActions().length);

      expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("a failed start during a quiet run is retried by the reconcile nudge", async () => {
    // The "stopped timer that's supposed to start" case: the start op
    // exhausts its retries (API down) and the run keeps going with no
    // further events (one long tool call). The refresh tick must notice
    // the divergence (shouldTrack && !tracking) and re-issue the start —
    // bounded by opChain idleness + the nudge cooldown.
    const oldRefresh = process.env.IN_AI_REFRESH_MS;
    const oldNudge = process.env.IN_AI_SYNC_NUDGE_MS;
    process.env.IN_AI_REFRESH_MS = "50";
    process.env.IN_AI_SYNC_NUDGE_MS = "1500";
    try {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      // The bulk start NEVER recovers.
      bulkFailForever = true;

      await fire(handlers, "session_start", ctx);
      await fire(handlers, "agent_start", ctx);

      // Burst 1: the start op's own 3 attempts. Then the op gives up and
      // the run sits quiet — the 50 ms refresh ticks see the divergence
      // (desired: on, owned: off) and the first cooldown-eligible tick
      // re-issues the start (burst 2 = attempt #4).
      await waitFor(
        () => bulkActions().filter((b) => b?.action === "start").length >= 4,
        10_000,
      );
      // The nudge must have used the remembered/cached target — the same
      // task id on every attempt, no duplicate tasks created.
      const startIds = bulkActions()
        .filter((b) => b?.action === "start")
        .map((b) => b?.ids?.[0]);
      expect(new Set(startIds).size).toBe(1);

      // Recover the API, then settle: the pending nudge op's next attempt
      // succeeds (or the settled-stop closes what it opened), and the
      // shutdown stop drains cleanly — no long tail of 5xx retries.
      bulkFailForever = false;
      await fire(handlers, "agent_settled", ctx);
      await fire(handlers, "session_shutdown", ctx);
      await waitForIdle(() => bulkActions().length, 100, 15_000);
    } finally {
      if (oldRefresh === undefined) delete process.env.IN_AI_REFRESH_MS;
      else process.env.IN_AI_REFRESH_MS = oldRefresh;
      if (oldNudge === undefined) delete process.env.IN_AI_SYNC_NUDGE_MS;
      else process.env.IN_AI_SYNC_NUDGE_MS = oldNudge;
    }
  });

  it("uses display.label for the footer label", async () => {
    // Overwrite the default settings with a custom footer label.
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        little_coder: {
          invoiceninja: {
            enabled: true,
            api_base: FAKE_BASE,
            api_key: "test-token",
            projects: { [projCwd]: "Proj One" },
            task_prefix: "AI",
            display: { period: "overall", include_billed: false, label: "in" },
          },
        },
      }),
    );
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    await waitFor(() =>
      footerTexts(ctx).some((t) =>
        /in 1h \d{2}m \d{2}s \(€50\.\d{2}\)/.test(t),
      ),
    );
    await fire(handlers, "agent_settled", ctx);
  });

  it("recovers the currency via a one-time client-show backfill", async () => {
    // No currency anywhere in the task list/show or the client list —
    // only the client SHOW carries one (settings.currency_id).
    mockClients = [{ id: "C1", name: "Client One" }];
    tasks = [baseTask({ client: undefined })];
    clientShow = {
      id: "C1",
      name: "Client One",
      settings: { currency_id: 2 },
    };

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() =>
      footerTexts(ctx).some((t) =>
        /ai 1h \d{2}m \d{2}s \(€50\.\d{2}\)/.test(t),
      ),
    );
    // The backfill hit the client show exactly once per client.
    const showCalls = calls.filter(
      (c) => c.method === "GET" && c.path === "/clients/C1",
    );
    expect(showCalls.length).toBe(1);
    await fire(handlers, "agent_settled", ctx);
  });

  it("live display ticks from an empty time_log (cost from the rate alone)", async () => {
    tasks = [baseTask({ time_log: "[]" })];
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    // Base is 0 (no closed entries); the live run extrapolates time AND
    // cost from the project rate (50/h) — e.g. "⠙ ai 0m 03s (€0.04)".
    await waitFor(() =>
      footerTexts(ctx).some((t) => {
        const m = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai 0m (\d{2})s \(€(\d+)\.(\d{2})\)/.exec(t);
        return !!m && (m[1] !== "00" || m[3] !== "00");
      }),
    );

    await fire(handlers, "agent_settled", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    // The mock time_log stays empty → back to the plain base, no spinner.
    await waitFor(() => footerTexts(ctx).some((t) => t === "ai 0m"));
  });

  it("closes a dangling running entry before starting", async () => {
    taskRunning = true;
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    const seq = bulkActions().map((b) => b?.action);
    expect(seq).toEqual(["stop", "start"]);
  });

  it("stops on session_shutdown when the agent never settled", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    await fire(handlers, "session_shutdown", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    await waitForIdle(() => bulkActions().length);
    // exactly one stop — the remembered id must not cause a second one
    expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
  });

  it("subagent processes contribute nothing (no heal, no bulk calls)", async () => {
    // A subagent child is a full pi process sharing the parent's cwd. The
    // parent's open entry spans the child's wall time, so the child must
    // NOT crash-heal (which would stop the parent's LIVE entry) nor open
    // or stop entries of its own. taskRunning = true is the parent's live
    // entry — with the guard missing, session_start would stop it.
    taskRunning = true;
    process.env.LITTLE_CODER_SUBAGENT = "1";

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await fire(handlers, "agent_settled", ctx);
    await fire(handlers, "session_shutdown", ctx);
    await waitForIdle(() => calls.length);

    // No timer mutation at all — not even the crash heal (the display
    // refreshes are read-only GETs and fine in a child).
    expect(bulkActions()).toEqual([]);
  });

  it("stays off (no API calls, footer hidden) when enabled is false", async () => {
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    doc.little_coder.invoiceninja.enabled = false;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(0);
    expect(ctx._setStatus).not.toHaveBeenCalled();
  });

  it("heals a dangling running entry on session_start (crash recovery)", async () => {
    taskRunning = true;
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    expect(
      notifyMessages(ctx).some((m) => m.includes("dangling running entry")),
    ).toBe(true);
  });

  it("crash heal suggests the estimated actual end from the last session", async () => {
    taskRunning = true;
    const nowSec = Math.floor(Date.now() / 1000);
    // An open entry started 2 h ago (the crashed run) — a large gap.
    timeLogOverride = JSON.stringify([
      [nowSec - 7_200, 0, "crashed run", true],
    ]);
    // The crashed session's file: last written an hour ago in this cwd.
    const sessDir = join(agentDir, "sessions", piSessionDirName(projCwd));
    mkdirSync(sessDir, { recursive: true });
    const estMs = Date.now() - 3_600_000;
    const sessFile = join(sessDir, "crashed.jsonl");
    writeFileSync(
      sessFile,
      JSON.stringify({ type: "session", version: 3, cwd: projCwd }) + "\n",
    );
    utimesSync(sessFile, estMs / 1000, estMs / 1000);

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    const msg = notifyMessages(ctx).find((m) =>
      m.includes("dangling running entry"),
    );
    expect(msg).toContain("estimated actual end");
    expect(msg).toContain("adjust the entry's end time in InvoiceNinja");
  });

  it("add maps this cwd to an API-verified project and writes settings", async () => {
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);

    const repo2Cwd = mkdtempSync(join(tmpdir(), "in-ai-repo2-"));
    try {
      const ctx = makeMockCtx(repo2Cwd);
      await handler("add Proj One", ctx);

      const msg = notifyMessages(ctx).find((m) =>
        m.startsWith("invoiceninja: mapped"),
      );
      expect(msg).toContain('project "Proj One" (id P1)');

      const doc = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf8"),
      ) as { little_coder: { invoiceninja: Record<string, unknown> } };
      expect(
        (doc.little_coder.invoiceninja.projects as Record<string, string>)[
          repo2Cwd
        ],
      ).toBe("Proj One");
      // the write preserves everything else
      expect(doc.little_coder.invoiceninja.api_key).toBe("test-token");
      expect(
        (doc.little_coder.invoiceninja.projects as Record<string, string>)[
          projCwd
        ],
      ).toBe("Proj One");
    } finally {
      rmSync(repo2Cwd, { recursive: true, force: true });
    }
  });

  it("add reports a not-found project and leaves settings untouched", async () => {
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);

    const ctx = makeMockCtx(projCwd);
    await handler("add Nope", ctx);

    const msg = notifyMessages(ctx).find((m) => m.includes("not found"));
    expect(msg).toContain('project "Nope" not found');
    expect(msg).toContain("Proj One");

    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(Object.keys(doc.little_coder.invoiceninja.projects as any)).toEqual([
      projCwd,
    ]);
  });

  it("add resolves a client name with a single project (stores a qualified pin)", async () => {
    mockProjects = [
      mockProjectRow,
      {
        id: "P2",
        name: "Solo Project",
        is_deleted: false,
        task_rate: 30,
        client_id: "CL2",
      },
    ];
    mockClients = [mockClient, { id: "CL2", name: "Solo Client" }];
    const soloCwd = join(projCwd, "Solo Client");
    mkdirSync(soloCwd, { recursive: true });

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(soloCwd);

    await handler("add", ctx);

    const msg = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: mapped"),
    );
    expect(msg).toContain(
      'client "Solo Client" / project "Solo Project" (id P2)',
    );
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(
      (doc.little_coder.invoiceninja.projects as Record<string, unknown>)[
        soloCwd
      ],
    ).toEqual({ client: "Solo Client", project: "Solo Project" });
  });

  it("add reports a client with multiple projects and suggests an explicit pin", async () => {
    mockProjects = [
      mockProjectRow,
      {
        id: "P2",
        name: "Solo Project",
        is_deleted: false,
        task_rate: 30,
        client_id: "CL2",
      },
      {
        id: "P3",
        name: "Solo Project 2",
        is_deleted: false,
        task_rate: 30,
        client_id: "CL2",
      },
    ];
    mockClients = [mockClient, { id: "CL2", name: "Solo Client" }];
    const soloCwd = join(projCwd, "Solo Client");
    mkdirSync(soloCwd, { recursive: true });

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(soloCwd);

    await handler("add", ctx);

    const msg = notifyMessages(ctx).find((m) => m.includes("is a client with"));
    expect(msg).toContain("2 projects");
    expect(msg).toContain('"Solo Project"');
    expect(msg).toContain('"Solo Project 2"');
    expect(msg).toContain('"Solo Client" "<project>"');
    // No mapping written.
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(Object.keys(doc.little_coder.invoiceninja.projects as any)).toEqual([
      projCwd,
    ]);
  });

  it("add <path> <client> <project> stores an explicit client-qualified pin", async () => {
    const repo2Cwd = mkdtempSync(join(tmpdir(), "in-ai-repo3-"));
    try {
      const { pi } = createMockPi();
      invoiceninjaExtension(pi as any);
      const handler = commandHandler(pi as any);
      const ctx = makeMockCtx(projCwd);

      await handler(`add ${repo2Cwd} Client One Proj One`, ctx);

      const msg = notifyMessages(ctx).find((m) =>
        m.startsWith("invoiceninja: mapped"),
      );
      expect(msg).toContain(
        `mapped ${repo2Cwd} → client "Client One" / project "Proj One" (id P1)`,
      );
      const doc = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf8"),
      ) as { little_coder: { invoiceninja: Record<string, unknown> } };
      expect(
        (doc.little_coder.invoiceninja.projects as Record<string, unknown>)[
          repo2Cwd
        ],
      ).toEqual({ client: "Client One", project: "Proj One" });
    } finally {
      rmSync(repo2Cwd, { recursive: true, force: true });
    }
  });

  it("add <path> <client> <project> with an unknown client is an error", async () => {
    const repo2Cwd = mkdtempSync(join(tmpdir(), "in-ai-repo4-"));
    try {
      const { pi } = createMockPi();
      invoiceninjaExtension(pi as any);
      const handler = commandHandler(pi as any);
      const ctx = makeMockCtx(projCwd);

      await handler(`add ${repo2Cwd} No Such Client Proj One`, ctx);

      const msg = notifyMessages(ctx).find((m) =>
        m.includes('no client named in "No Such Client Proj One"'),
      );
      expect(msg).toContain("Client One");
      const doc = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf8"),
      ) as { little_coder: { invoiceninja: Record<string, unknown> } };
      expect(
        Object.keys(doc.little_coder.invoiceninja.projects as any),
      ).toEqual([projCwd]);
    } finally {
      rmSync(repo2Cwd, { recursive: true, force: true });
    }
  });

  it("resolves a client-named mapping at runtime and starts its task", async () => {
    mockProjects = [
      mockProjectRow,
      {
        id: "P2",
        name: "Solo Project",
        is_deleted: false,
        task_rate: 30,
        client_id: "CL2",
      },
    ];
    mockClients = [mockClient, { id: "CL2", name: "Solo Client" }];
    tasks = [
      baseTask(),
      baseTask({
        id: "T2",
        project_id: "P2",
        client_id: "CL2",
        project: { id: "P2", name: "Solo Project", task_rate: 30 },
        client: { id: "CL2", name: "Solo Client", currency_id: 2 },
      }),
    ];
    const soloCwd = join(projCwd, "Solo Client");
    mkdirSync(soloCwd, { recursive: true });
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    (doc.little_coder.invoiceninja.projects as Record<string, unknown>)[
      soloCwd
    ] = "Solo Client";
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(soloCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    expect(bulkActions().find((b) => b?.action === "start")?.ids).toEqual([
      "T2",
    ]);

    await fire(handlers, "agent_settled", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    expect(bulkActions().find((b) => b?.action === "stop")?.ids).toEqual([
      "T2",
    ]);
  });

  it("does not start when the mapped client has multiple projects", async () => {
    mockProjects = [
      mockProjectRow,
      {
        id: "P2",
        name: "Solo Project",
        is_deleted: false,
        task_rate: 30,
        client_id: "CL2",
      },
      {
        id: "P3",
        name: "Solo Project 2",
        is_deleted: false,
        task_rate: 30,
        client_id: "CL2",
      },
    ];
    mockClients = [mockClient, { id: "CL2", name: "Solo Client" }];
    const ambCwd = join(projCwd, "amb");
    mkdirSync(ambCwd, { recursive: true });
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    (doc.little_coder.invoiceninja.projects as Record<string, unknown>)[
      ambCwd
    ] = "Solo Client";
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(ambCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await new Promise((r) => setTimeout(r, 50));
    expect(bulkActions()).toHaveLength(0);
    expect(
      notifyMessages(ctx).some((m) =>
        m.includes("is a client with 2 projects"),
      ),
    ).toBe(true);
  });

  it("token writes the API key to the user scope (opt-in preserved)", async () => {
    // Works while inactive: this is the FIRST setup step, so it must not
    // require an enabled config. Start from a keyless, disabled state.
    const doc0 = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    doc0.little_coder.invoiceninja.enabled = false;
    delete doc0.little_coder.invoiceninja.api_key;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc0));

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("token abcdef1234567890", ctx);

    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(doc.little_coder.invoiceninja.api_key).toBe("abcdef1234567890");
    // Opt-in is preserved: the command must NOT flip `enabled`.
    expect(doc.little_coder.invoiceninja.enabled).toBe(false);
    // Feedback masks the token (last 4 only) and names the activation step.
    const note = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API key"),
    );
    expect(note).toContain("…7890");
    expect(note).not.toContain("abcdef1234567890");
    expect(note).toContain("enabled: true");

    // With `enabled: true`, the same write reports the extension active.
    doc.little_coder.invoiceninja.enabled = true;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));
    await handler("token xyz9876543210", ctx);
    const activeNote = notifyMessages(ctx).find((m) => m.includes("…3210"));
    expect(activeNote).toContain("active");
  });

  it("token with no value is a usage warning (no write)", async () => {
    const before = readFileSync(join(agentDir, "settings.json"), "utf8");

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("token", ctx);

    expect(notifyMessages(ctx).join(" ")).toMatch(
      /usage: \/invoiceninja token <IN v5 API token>/,
    );
    expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(before);
  });

  it("test checks the live API end-to-end (read-only, no task creation)", async () => {
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("✓ auth");
    expect(out).toContain("✓ statics");
    expect(out).toContain("✓ mapping");
    expect(out).toContain('"AI" (T1)');
    expect(out).toContain("all good");
    // Read-only: no task creation, no start/stop.
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("test names the clients endpoint specifically when it fails", async () => {
    clientsDown = true;

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("✓ auth");
    expect(out).toContain("✓ statics");
    expect(out).toContain("✓ mapping");
    expect(out).toContain("✗ clients");
    expect(out).toContain("network: error");
    expect(out).not.toContain("✗ project/task");
    expect(calls.some((c) => c.path.startsWith("/clients"))).toBe(true);
  });

  it("test runs the API checks even when no mapping exists", async () => {
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx("/elsewhere/no-mapping");

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("✗ mapping");
    // The API checks ran to completion despite the missing mapping:
    expect(out).toContain("✓ projects");
    expect(out).toContain("✓ clients");
    expect(out).toContain("API is healthy");
    // Config gap, not an API failure: no error-style notify.
    const last = ctx._notify.mock.calls.at(-1);
    expect(last?.[1]).toBe("warning");
  });

  it("test works while disabled (credentials-only check) and says so", async () => {
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    doc.little_coder.invoiceninja.enabled = false;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("✓ auth");
    expect(out).toContain("✓ statics");
    expect(out).toContain("disabled");
    expect(out).not.toContain("mapping");
  });

  it("test reports rejected credentials", async () => {
    authFail = true;
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("credentials rejected (HTTP 403)");
    expect(out).toContain("check the API key");
  });

  it("test without a key is guidance (no network call)", async () => {
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    delete doc.little_coder.invoiceninja.api_key;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));
    delete process.env.IN_AI_API_KEY;

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("no API key");
    expect(out).toContain("/invoiceninja token");
    expect(calls).toHaveLength(0);
  });

  it("test without a base is guidance (no network call)", async () => {
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    delete doc.little_coder.invoiceninja.api_base;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));
    delete process.env.IN_API_BASE;

    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("test", ctx);

    const out = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API check"),
    );
    expect(out).toContain("no API base");
    expect(out).toContain("/invoiceninja base");
    expect(calls).toHaveLength(0);
  });

  it("base writes api_base to the user scope and reports active", async () => {
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("base https://in.example.com///", ctx);

    const note = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja: API base"),
    );
    expect(note).toContain("https://in.example.com");
    expect(note).toContain("set in");
    expect(note).toContain("active");
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(doc.little_coder.invoiceninja.api_base).toBe(
      "https://in.example.com",
    );
  });

  it("base keeps a subpath and rejects invalid/non-http URLs", async () => {
    const { pi } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("base not-a-url", ctx);
    expect(notifyMessages(ctx).some((m) => m.includes("not a valid URL"))).toBe(
      true,
    );

    await handler("base ftp://in.example.com", ctx);
    expect(notifyMessages(ctx).some((m) => m.includes("must be http(s)"))).toBe(
      true,
    );

    await handler("base https://in.example.com/in", ctx);
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(doc.little_coder.invoiceninja.api_base).toBe(
      "https://in.example.com/in",
    );
  });

  it("shows 'ai: no base' in the footer when enabled but no api_base", async () => {
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    delete doc.little_coder.invoiceninja.api_base;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));
    delete process.env.IN_API_BASE;

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await waitForIdle(() => footerTexts(ctx).length);
    expect(footerTexts(ctx).some((t) => t === "ai: no base")).toBe(true);
    expect(calls.length).toBe(0);
  });

  it("auto-creates the missing AI task once, then does not re-create", async () => {
    // The project exists but has no AI-prefixed task yet.
    tasks = [
      baseTask({ id: "T0", description: "Manual work", time_log: "[]" }),
    ];
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    // First resolve: no AI task → one create.
    await waitFor(() => calls.some((c) => c.path === "/tasks/create"));
    expect(calls.filter((c) => c.path === "/tasks/create")).toHaveLength(1);
    const created = calls.find((c) => c.path === "/tasks/create");
    expect((created?.body as { description?: string })?.description).toBe("AI");
    expect(
      notifyMessages(ctx).some((m) =>
        m.includes('created task "AI" in project "Proj One"'),
      ),
    ).toBe(true);

    // Tracking runs on the created task…
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    expect(bulkActions().find((b) => b?.action === "start")?.ids).toEqual([
      "T2",
    ]);
    await fire(handlers, "agent_settled", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

    // …and a later run reuses the cached resolution — no re-create.
    await fire(handlers, "agent_start", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(calls.filter((c) => c.path === "/tasks/create")).toHaveLength(1);
    expect(bulkActions().filter((b) => b?.action === "start").length).toBe(2);
  });

  it("status/on/off subcommands via the registered command", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const handler = commandHandler(pi as any);
    const ctx = makeMockCtx(projCwd);

    await handler("status", ctx);
    const statusMsg = notifyMessages(ctx).find((m) =>
      m.startsWith("invoiceninja:"),
    );
    expect(statusMsg).toContain("https://in.example.com");
    expect(statusMsg).toContain("timer       stopped");

    // off: writes enabled:false AND stops the in-flight timer.
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    await handler("off", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    let doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    expect(doc.little_coder.invoiceninja.enabled).toBe(false);
    expect(notifyMessages(ctx).some((m) => m.includes("OFF"))).toBe(true);

    // on: writes enabled:true again (timer resumes on the next agent_start).
    await handler("on", ctx);
    doc = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
      little_coder: { invoiceninja: Record<string, unknown> };
    };
    expect(doc.little_coder.invoiceninja.enabled).toBe(true);
    expect(
      notifyMessages(ctx).some((m) =>
        m.includes("the timer starts on the next agent start"),
      ),
    ).toBe(true);

    // The removed start/stop subcommands are unknown now.
    await handler("start", ctx);
    expect(
      notifyMessages(ctx).some((m) => m.includes("unknown subcommand")),
    ).toBe(true);
  });

  it("pauses the timer while the agent blocks on a user-wait tool", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    // ask_user starts → the timer pauses (one bulk stop, silent).
    await fire(handlers, "tool_execution_start", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

    // A NON user-wait tool does not touch the timer.
    await fire(handlers, "tool_execution_start", ctx, {
      toolName: "bash",
      toolCallId: "call_2",
    });
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "bash",
      toolCallId: "call_2",
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(bulkActions().filter((b) => b?.action === "stop")).toHaveLength(1);

    // The user answers → the timer resumes (a fresh bulk start).
    const startsBefore = bulkActions().filter(
      (b) => b?.action === "start",
    ).length;
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(
      () =>
        bulkActions().filter((b) => b?.action === "start").length >
        startsBefore,
    );

    await fire(handlers, "agent_settled", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual([
      "start",
      "stop",
      "start",
      "stop",
    ]);
  });

  it("the live display pauses while the timer pauses (user-wait)", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    // Ticking live first (spinner + seconds + moving cost).
    await waitFor(() =>
      footerTexts(ctx).some((t) =>
        /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai 1h \d{2}m \d{2}s \(€50\.\d{2}\)/.test(t),
      ),
    );

    // ask_user → pause (silent bulk stop).
    await fire(handlers, "tool_execution_start", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
    // The footer settles on the frameless server base — checked on the
    // LAST render (the pre-run base has the same text, and the
    // stop-render still carries a spinner frame).
    await waitFor(() =>
      /^ai 1h 00m \(€50\.00\)$/.test(footerTexts(ctx).at(-1) ?? ""),
    );

    // ...and stops ticking: no new renders while the human waits (the
    // 500 ms spinner is off and the API refresh is 30 s away).
    const renders = footerTexts(ctx).length;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(footerTexts(ctx).length).toBe(renders);

    // The answer resumes the run → a fresh bulk start, and the footer
    // starts ticking from the NEW local start stamp again.
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(
      () => bulkActions().filter((b) => b?.action === "start").length === 2,
    );
    await waitFor(() =>
      footerTexts(ctx).some((t) => {
        const m =
          /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ai 1h \d{2}m (?:(\d{2})s )?\(?€\d+\.(\d{2})\)?/.exec(t);
        return !!m && (m[1] !== "00" || m[2] !== "00");
      }),
    );

    await fire(handlers, "agent_settled", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual([
      "start",
      "stop",
      "start",
      "stop",
    ]);
  });

  it("does not bill the human-wait window when the first action is a user-wait tool (cold resolve)", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);

    // Fire BOTH events back-to-back without awaiting: the run's start op
    // is still resolving (cold cache) when the user-wait tool starts —
    // the stop-before-start race window.
    void fire(handlers, "agent_start", ctx);
    void fire(handlers, "tool_execution_start", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });

    // Let the in-flight resolve complete — with the guard it must NOT
    // open the entry while the human is waiting.
    await new Promise((r) => setTimeout(r, 50));
    expect(bulkActions().filter((b) => b?.action === "start")).toHaveLength(0);

    // The user answers → the entry opens NOW (the wait itself unbilled).
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    await fire(handlers, "agent_settled", ctx);
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
  });

  it("parallel user-wait calls pause once and resume on the LAST end", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    await fire(handlers, "tool_execution_start", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

    // A SECOND parallel user-wait call must not double-stop.
    await fire(handlers, "tool_execution_start", ctx, {
      toolName: "plannotator_submit_plan",
      toolCallId: "call_2",
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(bulkActions().filter((b) => b?.action === "stop")).toHaveLength(1);

    // The FIRST end alone must not resume (the second still waits).
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(bulkActions().filter((b) => b?.action === "start")).toHaveLength(1);

    // The LAST end resumes.
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "plannotator_submit_plan",
      toolCallId: "call_2",
    });
    await waitFor(
      () => bulkActions().filter((b) => b?.action === "start").length === 2,
    );
  });

  it("a settle while waiting wins — no resume after agent_settled", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    await fire(handlers, "tool_execution_start", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

    // The user aborts while the question is pending → the run settles
    // (the in-flight stop already happened; the settle stop is a no-op).
    await fire(handlers, "agent_settled", ctx);
    // A LATE tool_execution_end for the pending call must not resume.
    await fire(handlers, "tool_execution_end", ctx, {
      toolName: "ask_user",
      toolCallId: "call_1",
    });
    await waitForIdle(() => bulkActions().length);
    expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
  });

  it("network failure shows an error footer and does not throw", async () => {
    networkDown = true;
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await fire(handlers, "agent_settled", ctx);
    await fire(handlers, "session_shutdown", ctx);
    await waitForIdle(() => calls.length);
    expect(footerTexts(ctx).some((t) => t.startsWith("ai: !"))).toBe(true);
  });

  it("non-2xx responses surface as an api error footer", async () => {
    authFail = true;
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await waitForIdle(() => calls.length);
    expect(footerTexts(ctx).some((t) => t === "ai: ! api 403")).toBe(true);
  });

  it("colours the footer green while ready and red on an api error", async () => {
    // Healthy API, resolved task → the status text is wrapped in ANSI
    // green (the "working" color).
    {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);
      await waitForIdle(() => calls.length);
      expect(
        rawFooterTexts(ctx).some(
          (t) =>
            t.startsWith("\u001b[32m") &&
            t.endsWith("\u001b[0m") &&
            stripAnsi(t) === "ai 1h 00m (€50.00)",
        ),
      ).toBe(true);
      await fire(handlers, "session_shutdown", ctx);
      await waitForIdle(() => calls.length);
    }

    // 403 on the initial resolve → the SAME visible text, but wrapped in
    // ANSI red (the "not working" color).
    authFail = true;
    {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);
      await waitForIdle(() => calls.length);
      expect(
        rawFooterTexts(ctx).some(
          (t) =>
            t.startsWith("\u001b[31m") &&
            t.endsWith("\u001b[0m") &&
            stripAnsi(t) === "ai: ! api 403",
        ),
      ).toBe(true);
    }
  });

  it("404 on the task GET evicts the cache and re-resolves (re-creates)", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    // Full run — populates the resolution cache with T1.
    await fire(handlers, "session_start", ctx);
    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    await fire(handlers, "agent_settled", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

    // The task is deleted server-side.
    tasks = tasks.filter((t) => t.id !== "T1");

    // Next launch: the cached target 404s on GET /tasks/T1 → the cache
    // entry is evicted → the full resolve path re-creates the AI task.
    await fire(handlers, "session_start", ctx);
    await waitForIdle(() => calls.length);
    expect(calls.some((c) => c.path === "/tasks/create")).toBe(true);
    expect(footerTexts(ctx).some((t) => t.startsWith("ai 0m"))).toBe(true);
  });

  it("billed task shows the billed form unless include_billed is true", async () => {
    tasks = [baseTask({ invoice_id: "INV1" })];
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "session_start", ctx);
    await waitFor(() =>
      footerTexts(ctx).some((t) => t.includes("ai 0m (billed)")),
    );

    // include_billed=true counts the invoiced time again.
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    doc.little_coder.invoiceninja.display = {
      period: "overall",
      include_billed: true,
    };
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    await fire(handlers, "session_start", ctx);
    await waitFor(() =>
      footerTexts(ctx).some((t) => t.includes("ai 1h 00m (€50.00)")),
    );
  });

  it("inListAll paginates and concatenates (fetches page 2)", async () => {
    // Page 1: only a non-AI task. Page 2: the AI task.
    twoPages = true;
    tasks = [
      baseTask({ id: "T0", description: "Other work", time_log: "[]" }),
      baseTask(),
    ];
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    expect(calls.some((c) => /[?&]page=2/.test(c.path))).toBe(true);
    expect(bulkActions().find((b) => b?.action === "start")?.ids).toEqual([
      "T1",
    ]);
    expect(calls.some((c) => c.path === "/tasks/create")).toBe(false);
  });

  it("joins pagination params correctly when the path already has a query", async () => {
    // Regression: resolveTarget requests /tasks?project_tasks=… — the
    // paginator must append &per_page, not a second ? (a double ? is an
    // invalid URL that the lenient mock would otherwise mask).
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    const taskList = calls.find(
      (c) => c.path.startsWith("/tasks?") && c.path.includes("project_tasks"),
    );
    expect(taskList).toBeDefined();
    expect(taskList?.path).toContain("&per_page=200");
    expect(taskList?.path).not.toContain("??");
    expect(calls.some((c) => c.path.includes("??"))).toBe(false);
  });

  it("repo scope never supplies api_key / api_base (untrusted and trusted)", async () => {
    // Remove the user-scope key; the repo file offers its own.
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    delete doc.little_coder.invoiceninja.api_key;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    mkdirSync(join(projCwd, ".pi"), { recursive: true });
    writeFileSync(
      join(projCwd, ".pi", "settings.json"),
      JSON.stringify({
        little_coder: {
          invoiceninja: {
            api_key: "repo-key",
            api_base: "https://evil.example",
            projects: { [projCwd]: "Proj One" },
          },
        },
      }),
    );

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    // Untrusted repo: the whole project scope is ignored — no key, no calls.
    await fire(handlers, "session_start", ctx);
    await waitForIdle(() => calls.length);
    expect(calls.length).toBe(0);
    expect(footerTexts(ctx).some((t) => t === "ai: no key")).toBe(true);

    // Even a TRUSTED repo may not supply credentials (env + user scope
    // only) — still no key, still no calls to the repo-chosen host.
    const trustedDoc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    trustedDoc.defaultProjectTrust = "always";
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(trustedDoc));

    await fire(handlers, "session_start", ctx);
    await waitForIdle(() => calls.length);
    expect(calls.length).toBe(0);
    expect(calls.some((c) => c.path.includes("evil.example"))).toBe(false);
  });

  it("a repo projects map does not drop the user-scope api_key (per-key)", async () => {
    // Trusted repo defines ONLY invoiceninja.projects (no api_key). With
    // per-key resolution the user-scope api_key still applies — a
    // whole-block merge would have dropped it and never started.
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    doc.defaultProjectTrust = "always";
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    mkdirSync(join(projCwd, ".pi"), { recursive: true });
    writeFileSync(
      join(projCwd, ".pi", "settings.json"),
      JSON.stringify({
        little_coder: {
          invoiceninja: { projects: { [projCwd]: "Proj One" } },
        },
      }),
    );

    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));
    expect(bulkActions().find((b) => b?.action === "start")?.ids).toEqual([
      "T1",
    ]);
  });

  it("disabling mid-run does a best-effort stop (remembered target)", async () => {
    const { pi, handlers } = createMockPi();
    invoiceninjaExtension(pi as any);
    const ctx = makeMockCtx(projCwd);

    await fire(handlers, "agent_start", ctx);
    await waitFor(() => bulkActions().some((b) => b?.action === "start"));

    // The user disables the extension while tracking is active.
    const doc = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { little_coder: { invoiceninja: Record<string, unknown> } };
    doc.little_coder.invoiceninja.enabled = false;
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(doc));

    await fire(handlers, "agent_settled", ctx);
    await waitForIdle(() => bulkActions().length);
    const stops = bulkActions().filter((b) => b?.action === "stop");
    expect(stops).toHaveLength(1);
    expect(stops[0]?.ids).toEqual(["T1"]);
  });

  // ────────────────────────────────────────────────────────────────────
  // Delegated runs (pipeline / workflow):
  //
  // /review-*, /deep-plan, /deslop, and /workflow work in isolated pi
  // subagent processes while the parent sits in its command handler — no
  // agent run fires there. The pipeline machinery and the workflow runner
  // emit start/end/wait events on the shared delegation-timing channel
  // (_shared/delegation-timing.ts); the extension must keep its task
  // timer running for that subagent wall time, the same way it does for
  // an agent run, and pause it while every active run waits on the human.
  // ────────────────────────────────────────────────────────────────────
  describe("delegated runs (pipeline / workflow timing channel)", () => {
    function fireTiming(pi: MockPi, data: unknown): void {
      pi.events.emit(DELEGATION_TIMING_CHANNEL, data);
    }

    it("a workflow run tracks the task timer without any agent run", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);

      fireTiming(pi, {
        kind: "start",
        runId: "r-1",
        source: "workflow",
        command: "workflow",
        label: "my-flow",
      });
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));

      // The status command reports the active delegated run.
      const handler = commandHandler(pi as any);
      await handler("status", ctx);
      expect(
        notifyMessages(ctx).some((m) =>
          m.includes("delegated   1 active (0 waiting for user)"),
        ),
      ).toBe(true);

      fireTiming(pi, { kind: "end", runId: "r-1", source: "workflow" });
      await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
      expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
    });

    it("a pipeline run during an active agent run does not double-start or double-stop", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);
      await fire(handlers, "agent_start", ctx);
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));

      // The delegation starts while the agent run is active — the timer
      // is already on, so no second bulk start (and the resolve is a
      // cached same-task no-op).
      fireTiming(pi, {
        kind: "start",
        runId: "r-2",
        source: "pipeline",
        command: "review",
      });
      await waitForIdle(() => calls.length);
      expect(bulkActions().filter((b) => b?.action === "start")).toHaveLength(
        1,
      );

      // The run ends; the agent run is still active → still no stop.
      fireTiming(pi, { kind: "end", runId: "r-2", source: "pipeline" });
      await waitForIdle(() => calls.length);
      expect(bulkActions().filter((b) => b?.action === "stop")).toHaveLength(0);

      // The agent settles → now the timer stops, exactly once.
      await fire(handlers, "agent_settled", ctx);
      await waitForIdle(() => calls.length);
      expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
    });

    it("a fast-failing run (end before the start op commits) opens no entry", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);

      // Fire start + end back-to-back without awaiting: the start's target
      // resolve is still in flight (cold cache) when the run is already
      // over — the commit-time shouldTrack guard must drop the start.
      fireTiming(pi, { kind: "start", runId: "r-3", source: "workflow" });
      fireTiming(pi, { kind: "end", runId: "r-3", source: "workflow" });

      await waitForIdle(() => calls.length);
      expect(bulkActions().length).toBe(0);
    });

    it("a workflow gate pauses the timer and approval resumes it", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);

      fireTiming(pi, { kind: "start", runId: "r-4", source: "workflow" });
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));

      // The run reaches a gate prompt → it blocks on the human → pause.
      fireTiming(pi, {
        kind: "wait",
        runId: "r-4",
        source: "workflow",
        on: true,
      });
      await waitFor(() => bulkActions().some((b) => b?.action === "stop"));

      // The user approves → the run works again → a fresh start.
      fireTiming(pi, {
        kind: "wait",
        runId: "r-4",
        source: "workflow",
        on: false,
      });
      await waitFor(
        () => bulkActions().filter((b) => b?.action === "start").length === 2,
      );

      // The run finishes → stop.
      fireTiming(pi, { kind: "end", runId: "r-4", source: "workflow" });
      await waitFor(
        () => bulkActions().filter((b) => b?.action === "stop").length === 2,
      );
      expect(bulkActions().map((b) => b?.action)).toEqual([
        "start",
        "stop",
        "start",
        "stop",
      ]);
    });

    it("a user-wait pause does not stop the timer while a delegation is working", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);
      await fire(handlers, "agent_start", ctx);
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));

      // A workflow run is in flight alongside the agent run.
      fireTiming(pi, { kind: "start", runId: "r-5", source: "workflow" });
      await waitForIdle(() => calls.length);

      // The agent asks the user a question — the delegation is still
      // working, so the timer keeps running (no stop).
      await fire(handlers, "tool_execution_start", ctx, {
        toolName: "ask_user",
        toolCallId: "call_1",
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(bulkActions().filter((b) => b?.action === "stop")).toHaveLength(0);

      // The user answers — no duplicate start (the timer never stopped).
      await fire(handlers, "tool_execution_end", ctx, {
        toolName: "ask_user",
        toolCallId: "call_1",
      });
      await waitForIdle(() => calls.length);

      // The delegation ends and the agent settles → exactly one stop.
      fireTiming(pi, { kind: "end", runId: "r-5", source: "workflow" });
      await fire(handlers, "agent_settled", ctx);
      await waitForIdle(() => calls.length);
      expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
    });

    it("concurrent delegations: the timer stays on until the LAST run ends", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);

      fireTiming(pi, { kind: "start", runId: "a", source: "workflow" });
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));
      fireTiming(pi, { kind: "start", runId: "b", source: "pipeline" });
      await waitForIdle(() => calls.length);

      // First run ends — the second still works → no stop.
      fireTiming(pi, { kind: "end", runId: "a", source: "workflow" });
      await waitForIdle(() => calls.length);
      expect(bulkActions().filter((b) => b?.action === "stop")).toHaveLength(0);

      // Last run ends → exactly one stop.
      fireTiming(pi, { kind: "end", runId: "b", source: "pipeline" });
      await waitForIdle(() => calls.length);
      expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
    });

    it("a subagent child ignores delegation events", async () => {
      process.env.LITTLE_CODER_SUBAGENT = "1";
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);
      fireTiming(pi, { kind: "start", runId: "r-6", source: "workflow" });
      await waitForIdle(() => calls.length);
      // No bulk action may ever reach the API from a child process (the
      // display refresh is read-only and unaffected).
      expect(bulkActions().length).toBe(0);
    });

    it("malformed timing events are ignored without desyncing the state", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);

      for (const bad of [
        null,
        "string",
        42,
        [],
        {},
        { kind: "start" }, // missing runId
        { kind: "start", runId: "" }, // empty runId
        { kind: "start", runId: "r-7" }, // missing source
        { kind: "start", runId: "r-7", source: "other" },
        { kind: "bogus", runId: "r-7", source: "workflow" },
        { kind: "wait", runId: "r-7", source: "workflow" }, // on missing
        { kind: "wait", runId: "r-7", source: "workflow", on: "yes" },
        // end for an unknown run — a no-op that must not stop a timer
        { kind: "end", runId: "r-7", source: "workflow" },
      ]) {
        fireTiming(pi, bad);
      }
      await waitForIdle(() => calls.length);
      expect(bulkActions().length).toBe(0);

      // A valid pair still works after the garbage.
      fireTiming(pi, { kind: "start", runId: "r-7", source: "workflow" });
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));
      fireTiming(pi, { kind: "end", runId: "r-7", source: "workflow" });
      await waitFor(() => bulkActions().some((b) => b?.action === "stop"));
      expect(bulkActions().map((b) => b?.action)).toEqual(["start", "stop"]);
    });

    it("session_shutdown clears the delegated-run set", async () => {
      const { pi, handlers } = createMockPi();
      invoiceninjaExtension(pi as any);
      const ctx = makeMockCtx(projCwd);

      await fire(handlers, "session_start", ctx);

      fireTiming(pi, { kind: "start", runId: "r-8", source: "workflow" });
      await waitFor(() => bulkActions().some((b) => b?.action === "start"));

      const handler = commandHandler(pi as any);
      await handler("status", ctx);
      expect(notifyMessages(ctx).some((m) => m.includes("delegated"))).toBe(
        true,
      );

      // The session ends → the delegated-run set goes with it (a run can
      // never outlive its session).
      await fire(handlers, "session_shutdown", ctx);
      await waitForIdle(() => bulkActions().length);
      const ctx2 = makeMockCtx(projCwd);
      await handler("status", ctx2);
      expect(notifyMessages(ctx2).some((m) => m.includes("delegated"))).toBe(
        false,
      );
    });
  });
});
