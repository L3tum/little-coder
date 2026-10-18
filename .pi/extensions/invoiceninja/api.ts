/**
 * InvoiceNinja time tracking — IN v5 API client. Imports only from
 * ./config.ts (the entity shapes, the config type, isPlainObject); the
 * stateful extension entry (./index.ts) builds on this, so the module
 * graph stays acyclic (config.ts ← api.ts ← index.ts).
 *
 * Bounded (MAX_BODY_BYTES), timed-out (API_TIMEOUT_MS) fetches with the
 * v5 auth header, list pagination (MAX_PAGES), the single-task hot path,
 * the once-per-client currency backfill, and the effective-rate rule.
 * Best-effort paths (currency backfill) swallow their own failures: a
 * missing currency symbol is acceptable, a timer crash is not.
 *
 * IN v5 API — verified 2026-10-06 against in.mortimer.website + v5 source:
 *   - Auth header: X-Api-Token: <token>  (X-Api-Key → 403!)
 *   - start/stop: POST /api/v1/tasks/bulk {"action":"start|stop","ids":[id]}
 *     (there is no per-task start/stop route)
 *   - GET /api/v1/tasks/{id} returns the task object (client + project
 *     embedded); entity IDs are STRINGS ("Opnel5aKBz"), not numbers
 *   - task rate: task.rate > 0, else project.task_rate > 0 (Task::getRate)
 *   - /api/v1/statics → { currencies: [{id, code, symbol, …}], … }
 */

import {
  isPlainObject,
  type InClient,
  type InTask,
  type InvoiceNinjaConfig,
} from "./config.ts";

/** Per-request API timeout. */
export const API_TIMEOUT_MS = 10_000;
/** Hard cap on a response body (read in chunks; abort when exceeded). */
export const MAX_BODY_BYTES = 1024 * 1024;
/** Hard page cap for list pagination (20 × 200 = 4000 items). */
export const MAX_PAGES = 20;

export class InApiError extends Error {
  status: number;
  constructor(status: number, detail?: string) {
    super(detail || `HTTP ${status}`);
    this.name = "InApiError";
    this.status = status;
  }
}

/** Human-facing diagnosis for the /invoiceninja test command. */
export function describeApiError(e: unknown): string {
  if (e instanceof InApiError) {
    if (e.status === 401 || e.status === 403)
      return `credentials rejected (HTTP ${e.status}) — check the API key`;
    if (e.status === 404)
      return "HTTP 404 — check api_base (IN v5 expected, e.g. https://app.invoiceninja.org)";
    return `HTTP ${e.status}`;
  }
  return `network: ${shortErr(e)}`;
}

export interface ListResponse {
  data?: unknown;
  meta?: { pagination?: { total_pages?: unknown } };
}

/**
 * Read a response body as text, bounded at MAX_BODY_BYTES: read in chunks
 * and abort once the cap is exceeded (a hostile/misconfigured endpoint
 * cannot exhaust memory with an unbounded body).
 */
async function readBoundedBody(res: Response): Promise<string> {
  const body = res.body as
    | (ReadableStream<Uint8Array> & { getReader?: () => unknown })
    | null
    | undefined;
  const reader =
    body && typeof body.getReader === "function"
      ? (body.getReader() as ReadableStreamDefaultReader<Uint8Array>)
      : undefined;
  if (!reader) return res.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let oversized = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          oversized = true;
          break;
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      // Release the socket instead of letting it linger until GC.
      if (oversized && typeof reader.cancel === "function") {
        await reader.cancel().catch(() => undefined);
      }
    } catch {
      // best-effort
    }
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  if (oversized) throw new InApiError(0, "response too large");
  const bytes = Buffer.concat(
    chunks.map((c) => Buffer.from(c)),
    total,
  );
  return bytes.toString("utf8");
}

export async function inFetch(
  cfg: InvoiceNinjaConfig,
  method: "GET" | "POST",
  apiPath: string,
  body?: unknown,
): Promise<unknown> {
  if (!cfg.apiBase) {
    throw new Error("no api_base configured — /invoiceninja base <url>");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch(`${cfg.apiBase}${apiPath}`, {
      method,
      headers: {
        "X-Api-Token": cfg.apiKey, // v5: X-Api-Key → 403!
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await readBoundedBody(res);
    if (!res.ok) {
      throw new InApiError(res.status, text.slice(0, 200));
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

/** Page through a list endpoint (per_page=200), capped at MAX_PAGES. */
export async function inListAll(
  cfg: InvoiceNinjaConfig,
  apiPath: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const sep = apiPath.includes("?") ? "&" : "?";
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = (await inFetch(
      cfg,
      "GET",
      `${apiPath}${sep}per_page=200&page=${page}`,
    )) as ListResponse;
    const items = Array.isArray(data?.data) ? data.data : [];
    out.push(...(items as Record<string, unknown>[]));
    const totalPages = Number(data?.meta?.pagination?.total_pages ?? 1);
    if (items.length === 0 || page >= Math.min(totalPages || 1, MAX_PAGES)) {
      break;
    }
  }
  return out;
}

/**
 * Fetch one task by id (the hot path — replaces the old paginated list
 * walk). The response is a bare task object with `client`/`project`
 * embedded; a `{data: …}` wrapper is also accepted (same unwrap as
 * create). Returns null on a malformed (non-task) payload.
 */
export async function fetchTaskById(
  cfg: InvoiceNinjaConfig,
  taskId: string,
): Promise<InTask | null> {
  const raw = await inFetch(
    cfg,
    "GET",
    `/api/v1/tasks/${encodeURIComponent(taskId)}`,
  );
  return unwrapTask(raw);
}

function unwrapTask(raw: unknown): InTask | null {
  const t =
    isPlainObject(raw) && isPlainObject(raw["data"]) ? raw["data"] : raw;
  if (!isPlainObject(t) || typeof t["id"] !== "string" || !t["id"]) return null;
  return t as unknown as InTask;
}

export function prefixMatch(
  description: string | undefined,
  prefix: string,
): boolean {
  return (description ?? "")
    .trim()
    .toLowerCase()
    .startsWith(prefix.toLowerCase());
}

export function clientCurrencyId(
  client: InClient | undefined,
): number | undefined {
  const c = client?.currency_id ?? client?.settings?.currency_id;
  return typeof c === "number" && c > 0 ? c : undefined;
}

/** client_id → currency_id recovered via a client-show (0 = confirmed
 * absent). The backfill is attempted once per client per process.
 *
 * Module-level by design (the only state in this module): one GET per
 * client per process lifetime, bounded by the number of distinct clients
 * the extension touches in one run (the task list is capped at MAX_PAGES),
 * deliberately not persisted — a cached currency id is a display nicety, and
 * a wrong symbol after an API-side currency change is cheaper than a second
 * client-show per client per refresh. */
const clientCurrencyBackfill = new Map<string, number>();

/**
 * One-time GET /api/v1/clients/{id} to recover the client's currency id
 * when neither the task snapshot's embedded client (include=client) nor
 * the resolved client object carried one. Best-effort: any failure just
 * means "no currency" (the amount renders without a symbol).
 */
export async function backfillClientCurrencyId(
  cfg: InvoiceNinjaConfig,
  clientId: string,
): Promise<number | undefined> {
  if (clientCurrencyBackfill.has(clientId)) {
    const v = clientCurrencyBackfill.get(clientId)!;
    return v > 0 ? v : undefined;
  }
  let v = 0;
  try {
    const c = (await inFetch(
      cfg,
      "GET",
      `/api/v1/clients/${encodeURIComponent(clientId)}`,
    )) as InClient;
    v = clientCurrencyId(c) ?? 0;
  } catch {
    // best effort — no currency symbol
  }
  clientCurrencyBackfill.set(clientId, v);
  return v > 0 ? v : undefined;
}

/** Effective rate of a fetched task: task.rate, else its embedded project's
 * task_rate, else the resolve-time fallback. */
export function effectiveTaskRate(task: InTask, fallback: number): number {
  const r = Number(task.rate);
  if (Number.isFinite(r) && r > 0) return r;
  const pr = Number(task.project?.task_rate);
  if (Number.isFinite(pr) && pr > 0) return pr;
  return fallback;
}

export function shortErr(e: unknown): string {
  if (e instanceof InApiError) return `api ${e.status}`;
  if (e instanceof Error && e.name === "AbortError") return "timeout";
  return "error";
}
