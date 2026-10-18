/**
 * InvoiceNinja time tracking — config types + pure parsing/matching
 * helpers (unit-tested through the extension's index.test.ts, which
 * re-exports them from ./index.ts).
 *
 * Leaf module: it imports nothing from its siblings — api.ts, display.ts
 * and index.ts import from here, which keeps the module graph acyclic.
 * The IN v5 entity shapes (InProject / InClient / InTask) live here for
 * the same reason: they are shared by the API client (api.ts) and the
 * pure matchers below, and api.ts must not host anything config.ts needs.
 *
 * CONFIGURATION — in <agent dir>/settings.json (user scope), like all other
 * little_coder settings (hot-reloaded; no restart needed):
 *
 *   {
 *     "little_coder": {
 *       "invoiceninja": {
 *         "enabled": true,                          // opt-in — off unless explicitly true
 *         "api_base": "https://in.mortimer.website", // required (fallback: $IN_API_BASE) — /invoiceninja base <url>
 *         "api_key": "<IN v5 API token>",            // required (fallback: $IN_AI_API_KEY) — /invoiceninja token <token>
 *         "projects": {                             // cwd path prefix -> project NAME
 *           "/path/to/little-coder": "Little Coder",
 *           "/path/to/another-repo": { "client": "Acme", "project": "General" }
 *         },
 *         "task_prefix": "AI",                       // optional, default "AI"
 *         "display": {
 *           "period": "today",                       // today | week | month | overall
 *           "include_billed": false                  // also count already-invoiced time
 *         }
 *       }
 *     }
 *   }
 *
 * CONFIG PRECEDENCE — per key, first scope that HAS the key wins:
 *   - api_key / api_base: $IN_AI_API_KEY / $IN_API_BASE env vars first, then
 *     the USER (agent-dir) scope, then the pkg-shipped scope — NEVER the
 *     per-repo scope. A trusted repo can therefore not redirect our API
 *     token at a host of its choice (api_base) nor borrow user-scope
 *     credentials through its own settings file (api_key). There is NO
 *     built-in default for api_base — without a base (and a key) the
 *     extension stays off (footer: `ai: no base` / `ai: no key`).
 *   - enabled / projects / task_prefix / display: per key, first scope that
 *     HAS the key wins, in house resolver order — trusted-repo scope → user
 *     (agent-dir) scope → pkg-shipped scope (repo scope only when the
 *     project is trusted, resolved fail-closed via the shared
 *     isProjectTrustedFailClosed matrix — an untrusted repo's invoiceninja
 *     block is ignored entirely).
 *   Resolution is per key, so a repo that defines only
 *   `invoiceninja.projects` does NOT silently drop the user-scope
 *   api_key / api_base (and vice versa).
 */

import path from "node:path";

export type Period = "today" | "week" | "month" | "overall";
const PERIODS: readonly Period[] = ["today", "week", "month", "overall"];

export interface InvoiceNinjaConfig {
  enabled: boolean;
  /** No built-in default — required for any operation. */
  apiBase: string | null;
  apiKey: string;
  /** cwd path prefix (or exact cwd) → project name, or a client-qualified pin. */
  projects: Record<string, ProjectMapEntry>;
  taskPrefix: string;
  period: Period;
  includeBilled: boolean;
  /** Leading footer label (default "ai"). */
  label: string;
}

/**
 * A `projects` map entry: a plain project name, or a client-qualified pin
 * (needed when the same project name exists under several clients).
 */
export type ProjectMapEntry = string | { client: string; project: string };

/**
 * IN v5 entity shapes (best-effort server JSON): shared by the API client
 * (api.ts), the pure matchers below, and the extension entry (index.ts).
 */
export interface InProject {
  id: string;
  name?: string;
  is_deleted?: boolean;
  task_rate?: number;
  client_id?: string;
}

export interface InClient {
  id: string;
  name?: string;
  is_deleted?: boolean;
  currency_id?: number;
  settings?: { currency_id?: number };
}

export interface InTask {
  id: string;
  description?: string;
  rate?: number;
  is_running?: boolean;
  is_deleted?: boolean;
  invoice_id?: string;
  client_id?: string;
  project_id?: string;
  time_log?: unknown;
  client?: InClient;
  /** Single-task responses embed the parent project (list items may not). */
  project?: InProject;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function stripTrailingSlashes(v: string): string {
  return v.replace(/\/+$/, "");
}

function parsePeriod(v: unknown): Period {
  return typeof v === "string" && (PERIODS as readonly string[]).includes(v)
    ? (v as Period)
    : "today";
}

/**
 * Parse the `little_coder.invoiceninja` config block. Fail-safe: every
 * invalid/missing field falls back to a default; never throws.
 */
export function parseInvoiceNinjaConfig(raw: unknown): InvoiceNinjaConfig {
  const o = isPlainObject(raw) ? raw : {};
  const display = isPlainObject(o.display) ? o.display : {};
  const rawProjects = isPlainObject(o.projects) ? o.projects : {};
  const projects: Record<string, ProjectMapEntry> = {};
  for (const [k, v] of Object.entries(rawProjects)) {
    if (!k.trim()) continue;
    if (typeof v === "string" && v.trim()) {
      projects[k.trim()] = v.trim();
    } else if (isPlainObject(v)) {
      const project =
        typeof v["project"] === "string" ? v["project"].trim() : "";
      const client = typeof v["client"] === "string" ? v["client"].trim() : "";
      if (project) projects[k.trim()] = client ? { client, project } : project;
    }
  }
  // No built-in default: the user must set api_base explicitly
  // (/invoiceninja base <url> or $IN_API_BASE).
  const apiBase =
    typeof o.api_base === "string" && o.api_base.trim()
      ? stripTrailingSlashes(o.api_base.trim())
      : null;
  return {
    // Opt-in: a fresh invoiceninja block (no explicit `enabled: true`) is
    // entirely off — only the literal boolean true enables the extension.
    enabled: o.enabled === true,
    apiBase,
    apiKey: typeof o.api_key === "string" ? o.api_key.trim() : "",
    projects,
    taskPrefix:
      typeof o.task_prefix === "string" && o.task_prefix.trim()
        ? o.task_prefix.trim()
        : "AI",
    period: parsePeriod(display.period),
    includeBilled: display.include_billed === true,
    label:
      typeof display.label === "string" && display.label.trim()
        ? display.label.trim().slice(0, 12)
        : "ai",
  };
}

/**
 * Match cwd against the projects map: exact match or longest configured
 * path prefix (keys and cwd are resolved to absolute paths first).
 * Returns the entry's project name plus the client pin when the entry is
 * client-qualified.
 */
export function matchProjectForCwd(
  projects: Record<string, ProjectMapEntry>,
  cwd: string,
): { key: string; name: string; client?: string } | null {
  let absCwd: string;
  try {
    absCwd = path.resolve(cwd);
  } catch {
    return null;
  }
  let best: { key: string; absKey: string; entry: ProjectMapEntry } | null =
    null;
  for (const [key, entry] of Object.entries(projects)) {
    let absKey: string;
    try {
      absKey = path.resolve(key);
    } catch {
      continue;
    }
    const hit = absCwd === absKey || absCwd.startsWith(absKey + path.sep);
    if (hit && (!best || absKey.length > best.absKey.length)) {
      best = { key, absKey, entry };
    }
  }
  if (!best) return null;
  return typeof best.entry === "string"
    ? { key: best.key, name: best.entry }
    : { key: best.key, name: best.entry.project, client: best.entry.client };
}

/** Case/space-insensitive IN name comparison ("General " == "general"). */
export function inNameEq(a: string | undefined | null, b: string): boolean {
  return (a ?? "").trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Resolve a candidate name against the live projects — and, when it is no
 * project name, against the live clients (the common "every project is
 * called General, so the client is the identity" layout):
 *  - project:        exact (case-insensitive) project name match
 *  - client-single:  name is a client with exactly ONE live project
 *  - client-multi:   name is a client with several live projects
 *  - none:           no usable match (incl. qualified pins whose client or
 *                    project name is unknown)
 * Inputs must already be filtered to non-deleted items.
 */
export function matchProjectOrClient(
  projects: InProject[],
  clients: InClient[],
  name: string,
  clientName?: string,
):
  | {
      kind: "project";
      project: InProject;
    }
  | {
      kind: "client-single";
      client: InClient;
      project: InProject;
    }
  | {
      kind: "client-multi";
      client: InClient;
      projects: InProject[];
    }
  | { kind: "none" } {
  if (clientName) {
    const client = clients.find((c) => inNameEq(c.name, clientName));
    if (!client) return { kind: "none" };
    const under = projects.filter((p) => p.client_id === client.id);
    const project = under.find((p) => inNameEq(p.name, name));
    return project ? { kind: "project", project } : { kind: "none" };
  }
  const project = projects.find((p) => inNameEq(p.name, name));
  if (project) return { kind: "project", project };
  const matching = clients.filter((c) => inNameEq(c.name, name));
  if (matching.length === 1) {
    const under = projects.filter((p) => p.client_id === matching[0].id);
    if (under.length === 1)
      return { kind: "client-single", client: matching[0], project: under[0] };
    if (under.length > 1)
      return { kind: "client-multi", client: matching[0], projects: under };
  }
  return { kind: "none" };
}
