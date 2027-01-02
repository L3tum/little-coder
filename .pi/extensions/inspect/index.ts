// Perf M1 — capture model (see docs/architecture.md "pi-inspect capture
// gating"):
//
// * GATE: per-event capture (session_start / before_agent_start /
//   before_provider_request) does NOTHING unless capture is armed — either
//   explicitly via `LITTLE_CODER_INSPECT_CAPTURE=1`, or implicitly by ANY
//   use of the /inspect command in this process (the viewer consumer).
//   Default per-LLM-request cost: a boolean check.
// * REFERENCE, DON'T EMBED: the armed hot path stores object REFERENCES
//   (payload, ctx) into the shared side-table and schedules a flush. No
//   JSON.stringify, no fs, no package discovery runs inside the hook.
// * ASYNC + COALESCED: serialization + writes happen on a debounced
//   (~FLUSH_DEBOUNCE_MS) async flush chained through node:fs/promises —
//   an N-request burst produces ONE snapshot write, not N. Durability
//   traded: a hard crash can lose the last <FLUSH_DEBOUNCE_MS of captures
//   (explicit /inspect actions still await their write; session_shutdown
//   flushes before exit).
// * CACHE: DefaultPackageManager.resolve (the expensive package scan)
//   runs at most ONCE per process per cwd; toggles invalidate it.
// * CAP: MAX_SNAPSHOTS index records on disk (oldest files unlinked) and
//   MAX_TRACKED_SESSIONS in-memory capture states (oldest dropped).
//
// All mutable cross-cutting state lives on globalThis under
// `__littleCoderInspectState` — the REQUIRED side-table pattern
// (_shared/subprocess.ts, _shared/evidence-store.ts): pi's per-extension
// jiti loader gives each importer its own module instance, so module-scope
// state across that boundary is the documented bug class that has bitten
// three times.
import { spawnSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch as fsWatch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import {
  mkdir as mkdirAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import {
  dirname,
  join as joinPath,
  relative as relativePath,
  resolve as resolvePath,
} from "node:path";
import { fileURLToPath } from "node:url";
import openFn, { apps } from "open";
import { canAccessPowerShell, isWsl } from "wsl-utils";
import {
  type BuildSystemPromptOptions,
  DefaultPackageManager,
  type ExtensionAPI,
  type ExtensionContext,
  parseFrontmatter,
  type ResolvedResource,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { startSubprocess } from "../_shared/subprocess.js";
// Same shared policy module the launcher and subagent runner use (see the
// module header there for the env knob and machine-derived default cap).
import { heapCapArg } from "../_shared/process-policy.mjs";

const inspectPackageRoot = resolvePath(
  fileURLToPath(new URL("../../../node_modules/pi-inspect/", import.meta.url)),
);
const serverPath = joinPath(inspectPackageRoot, "server.js");
const port = 5462;
const url = `http://localhost:${port}`;

// Paths resolve lazily (not at module load) so tests and users can
// redirect the whole store: LITTLE_CODER_INSPECT_DIR moves the entire
// inspect root; INSPECT_SNAPSHOT_DIR moves just the snapshots dir and is
// honored for parity with pi-inspect's server (lib/snapshot.js reads the
// same variable — the dashboard and this extension MUST agree on the root
// or the UI shows stale data; both knobs are documented together in
// docs/architecture.md).
function inspectDir(): string {
  return (
    process.env.LITTLE_CODER_INSPECT_DIR ||
    joinPath(homedir(), ".pi", "agent", "inspect")
  );
}
function snapDir(): string {
  return (
    process.env.INSPECT_SNAPSHOT_DIR || joinPath(inspectDir(), "snapshots")
  );
}
function indexPath(): string {
  return joinPath(snapDir(), "index.json");
}
function reqDir(): string {
  return joinPath(inspectDir(), "requests");
}
const REQ_STALE_MS = 60 * 60 * 1000; // 1 hour

// Documented eviction caps (Perf M1 memory-growth half):
// - MAX_SNAPSHOTS: newest-N index records kept on disk; evicted sessions'
//   snapshot files are unlinked.
// - MAX_TRACKED_SESSIONS: in-memory per-session capture states (payload
//   references!) kept live; oldest evicted first.
export const MAX_SNAPSHOTS = 20;
export const MAX_TRACKED_SESSIONS = 16;
// Debounce window for the coalesced async flush: an N-request burst within
// this window serializes + writes ONCE. Exported so tests pin coalescing.
export const FLUSH_DEBOUNCE_MS = 250;
// Grace between the session_shutdown SIGINT and the SIGKILL escalation —
// exported so tests can fast-forward the fixed window under fake timers.
export const SIGINT_GRACE_MS = 500;

let child: ChildProcess | null = null;
let lastStderr = "";
let piRef: ExtensionAPI | null = null;
// Auto-stop bookkeeping (session_shutdown): the ChildProcess handle of the
// server this process actually spawned on a free port — never the result
// of a port scan — so session_shutdown signals ONLY that process and an
// externally started :5462 server is never touched. The handle IS the
// process identity: the OS recycles a pid only after its owner exits, and
// the exit handler below clears the record on exit — so a non-null record
// at shutdown time necessarily still points at OUR server. No ps/PowerShell
// start-time verification (and no leaked server when those probes are
// missing or unparseable) is needed.
let startedChild: ChildProcess | null = null;

function probePort(p: number, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ port: p, host: "127.0.0.1" });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

async function waitForPort(p: number, totalMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < totalMs) {
    if (await probePort(p)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function findPidsOnPort(p: number): number[] {
  if (process.platform === "win32") {
    const r = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
    if (r.status !== 0) return [];
    const pids = new Set<number>();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      if (m && Number(m[1]) === p) pids.add(Number(m[2]));
    }
    return [...pids];
  }
  const r = spawnSync("lsof", ["-tiTCP:" + p, "-sTCP:LISTEN"], {
    encoding: "utf8",
  });
  if (r.status !== 0) return [];
  return r.stdout
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
}

function killPid(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  if (process.platform === "win32") {
    // taskkill has no graceful signal: /F only for the hard kill
    spawnSync(
      "taskkill",
      signal === "SIGKILL"
        ? ["/F", "/PID", String(pid)]
        : ["/PID", String(pid)],
      { stdio: "ignore" },
    );
  } else {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function sanitize(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

type IndexEntry = {
  id: string;
  cwd: string | null;
  name: string | null;
  model: string | null;
  capturedAt: number;
};

function parseIndex(raw: string): IndexEntry[] {
  const parsed = JSON.parse(raw) as { sessions?: IndexEntry[] };
  return Array.isArray(parsed.sessions) ? parsed.sessions : [];
}

// Sync read stays for the explicit `/inspect list` command (a user action,
// not the hot path). The hot persistence path below is async.
function readIndex(): IndexEntry[] {
  try {
    return parseIndex(readFileSync(indexPath(), "utf8"));
  } catch (e: unknown) {
    const code =
      e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
    if (code !== "ENOENT")
      console.warn(
        `pi-inspect: read index: ${e instanceof Error ? e.message : String(e)}`,
      );
    return [];
  }
}

/**
 * Async, atomic (tmp+rename), capped index upsert. Eviction: keep the
 * MAX_SNAPSHOTS newest records; unlink the snapshot files of the rest —
 * this is the documented bound on disk growth.
 */
async function upsertIndexAsync(entry: IndexEntry): Promise<void> {
  const dir = snapDir();
  await mkdirAsync(dir, { recursive: true });
  let list: IndexEntry[] = [];
  try {
    list = parseIndex(await readFileAsync(indexPath(), "utf8"));
  } catch (e: unknown) {
    const code =
      e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
    if (code !== "ENOENT")
      console.warn(
        `pi-inspect: read index: ${e instanceof Error ? e.message : String(e)}`,
      );
  }
  list = list.filter((e) => e.id !== entry.id);
  list.push(entry);
  list.sort((a, b) => b.capturedAt - a.capturedAt);
  const evicted = list.slice(MAX_SNAPSHOTS);
  list = list.slice(0, MAX_SNAPSHOTS);
  for (const gone of evicted) {
    try {
      await unlinkAsync(joinPath(dir, `${sanitize(gone.id)}.json`));
    } catch {
      /* already gone */
    }
  }
  const path = indexPath();
  await writeFileAsync(
    `${path}.tmp`,
    JSON.stringify({ sessions: list }, null, 2),
    "utf8",
  );
  await renameAsync(`${path}.tmp`, path);
}

// Perf HIGH 1: a complete session store and provider payload can be many
// times larger than the useful dashboard view. Keep the pi-inspect consumer
// contract (the same top-level fields and array/object shapes), but persist a
// bounded preview when a payload crosses a cheap size/count threshold.
// Small snapshots are returned by reference, so their bytes remain unchanged.
export const INSPECT_COMPACT_SESSION_ENTRIES = 256;
export const INSPECT_COMPACT_PROVIDER_MESSAGES = 64;
export const INSPECT_COMPACT_STRING_CHARS = 4096;
const INSPECT_SNAPSHOT_COMPACT_BUDGET = 128 * 1024;
const INSPECT_SNAPSHOT_FULL_ARRAY_ITEMS = 4096;
const INSPECT_SNAPSHOT_COMPACT_ARRAY_ITEMS = 512;
const INSPECT_SNAPSHOT_SYSTEM_PROMPT_CHARS = 64 * 1024;
const INSPECT_SNAPSHOT_COMPACTED_KEY = "__littleCoderCompacted";

type CompactValueOptions = {
  maxStringChars: number;
  maxArrayItems: number;
  maxDepth: number;
  maxNodes: number;
};

type CompactState = {
  nodes: number;
  ancestors: WeakSet<object>;
};

/** Exact compact-JSON byte size for a string, stopping at `maxBytes`. */
function jsonStringSizeUpTo(text: string, maxBytes: number): number {
  let bytes = 2; // surrounding quotes
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let width: number;
    if (code === 0x22 || code === 0x5c) width = 2;
    else if (
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    )
      width = 2;
    else if (code < 0x20) width = 6;
    else {
      const point = text.codePointAt(i)!;
      width = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      if (point > 0xffff) i++;
    }
    bytes += width;
    if (bytes > maxBytes) return bytes;
  }
  return bytes;
}

/**
 * Cheap JSON size probe. It deliberately does not call JSON.stringify: the
 * probe stops as soon as the budget is exceeded and never materializes a
 * second full snapshot string.
 */
function jsonSizeExceeds(
  value: unknown,
  budget: number,
  ancestors = new WeakSet<object>(),
): boolean {
  let used = 0;
  const visit = (current: unknown, depth = 0): boolean => {
    if (depth > 32) return true;
    if (current === null) {
      used += 4;
      return used > budget;
    }
    const kind = typeof current;
    if (kind === "string") {
      const text = current as string;
      used += jsonStringSizeUpTo(text, budget - used + 1);
      return used > budget;
    }
    if (kind === "number" || kind === "boolean") {
      used += 16;
      return used > budget;
    }
    if (kind === "bigint") {
      used += String(current).length + 2;
      return used > budget;
    }
    if (kind !== "object") {
      used += 8;
      return used > budget;
    }
    const object = current as object;
    if (ancestors.has(object)) {
      used += 16; // cyclic values are compacted by compactValue below
      return used > budget;
    }
    ancestors.add(object);
    if (Array.isArray(current)) {
      used += 2;
      for (const item of current) {
        used += 1;
        if (visit(item, depth + 1)) return true;
      }
    } else {
      used += 2;
      for (const key in object) {
        if (!Object.prototype.hasOwnProperty.call(object, key)) continue;
        used += jsonStringSizeUpTo(key, budget - used + 1) + 3;
        if (used > budget) return true;
        if (visit((current as Record<string, unknown>)[key], depth + 1))
          return true;
      }
    }
    ancestors.delete(object);
    return used > budget;
  };
  return visit(value);
}

function compactValue(
  value: unknown,
  options: CompactValueOptions,
  state: CompactState = { nodes: 0, ancestors: new WeakSet<object>() },
  depth = 0,
): unknown {
  if (state.nodes++ >= options.maxNodes || depth > options.maxDepth)
    return "[truncated]";
  if (value === null) return null;
  if (typeof value === "string")
    return value.length > options.maxStringChars
      ? `${value.slice(0, options.maxStringChars)}…[truncated]`
      : value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  )
    return undefined;
  if (typeof value !== "object") return String(value);

  const object = value as object;
  if (state.ancestors.has(object)) return "[Circular]";
  state.ancestors.add(object);
  try {
    if (Array.isArray(value)) {
      // Context collections are chronological; retain the newest items when
      // a collection has to be shortened.
      const source =
        value.length > options.maxArrayItems
          ? value.slice(-options.maxArrayItems)
          : value;
      return source.map((item) => {
        const compacted = compactValue(item, options, state, depth + 1);
        return compacted === undefined ? null : compacted;
      });
    }
    const output: Record<string, unknown> = {};
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (state.nodes >= options.maxNodes) break;
      const compacted = compactValue(
        (value as Record<string, unknown>)[key],
        options,
        state,
        depth + 1,
      );
      if (compacted !== undefined) output[key] = compacted;
    }
    return output;
  } finally {
    state.ancestors.delete(object);
  }
}

function compactOptions(
  maxArrayItems: number,
  maxStringChars = INSPECT_COMPACT_STRING_CHARS,
): CompactValueOptions {
  return {
    maxStringChars,
    maxArrayItems,
    maxDepth: 6,
    maxNodes: 4096,
  };
}

type CompactNote = {
  total?: number;
  retained?: number;
  chars?: number;
  retainedChars?: number;
};

/**
 * Build a consumer-compatible compact snapshot. No nested object is cloned
 * unless it actually needs compaction; ordinary snapshots therefore retain
 * their previous serialization and object identities.
 */
function compactSnapshot(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
    return snapshot;
  const source = snapshot as Record<string, unknown>;
  const output: Record<string, unknown> = { ...source };
  const notes: Record<string, CompactNote> = {};
  let changed = false;

  if (Array.isArray(source.sessionEntries)) {
    const entries = source.sessionEntries;
    if (
      entries.length > INSPECT_SNAPSHOT_FULL_ARRAY_ITEMS ||
      jsonSizeExceeds(entries, INSPECT_SNAPSHOT_COMPACT_BUDGET)
    ) {
      const compactedEntries = compactValue(
        entries,
        compactOptions(INSPECT_COMPACT_SESSION_ENTRIES, 2048),
      );
      output.sessionEntries = compactedEntries;
      changed = true;
      notes.sessionEntries = {
        total: entries.length,
        retained: Array.isArray(compactedEntries) ? compactedEntries.length : 0,
      };
    }
  }

  if (source.providerPayload !== null && source.providerPayload !== undefined) {
    const payload = source.providerPayload;
    const messages =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as { messages?: unknown }).messages
        : undefined;
    const messageCount = Array.isArray(messages) ? messages.length : 0;
    if (
      messageCount > INSPECT_COMPACT_PROVIDER_MESSAGES ||
      jsonSizeExceeds(payload, INSPECT_SNAPSHOT_COMPACT_BUDGET)
    ) {
      let compactInput = payload;
      if (
        Array.isArray(messages) &&
        messages.length > INSPECT_COMPACT_PROVIDER_MESSAGES
      ) {
        compactInput = {
          ...(payload as Record<string, unknown>),
          messages: messages.slice(-INSPECT_COMPACT_PROVIDER_MESSAGES),
        };
      }
      const compactedPayload = compactValue(
        compactInput,
        compactOptions(INSPECT_COMPACT_PROVIDER_MESSAGES),
      );
      output.providerPayload = compactedPayload;
      changed = true;
      const compactedMessages =
        compactedPayload &&
        typeof compactedPayload === "object" &&
        !Array.isArray(compactedPayload)
          ? (compactedPayload as { messages?: unknown }).messages
          : undefined;
      notes.providerPayload = {
        total: messageCount,
        retained: Array.isArray(compactedMessages)
          ? compactedMessages.length
          : 0,
      };
    }
  }

  if (
    typeof source.systemPrompt === "string" &&
    source.systemPrompt.length > INSPECT_SNAPSHOT_SYSTEM_PROMPT_CHARS
  ) {
    const prompt = source.systemPrompt;
    output.systemPrompt = `${prompt.slice(0, INSPECT_SNAPSHOT_SYSTEM_PROMPT_CHARS)}…[truncated]`;
    changed = true;
    notes.systemPrompt = {
      chars: prompt.length,
      retainedChars: INSPECT_SNAPSHOT_SYSTEM_PROMPT_CHARS,
    };
  }

  // Tool/command metadata is normally small, but pathological registrations
  // must not defeat the snapshot bound either. activeTools remains a flat
  // name list so the dashboard can still construct its active-name set.
  for (const key of [
    "systemPromptOptions",
    "commands",
    "tools",
    "activeTools",
    "disabledItems",
    "pendingItems",
  ]) {
    const value = source[key];
    if (
      value === null ||
      value === undefined ||
      (!jsonSizeExceeds(value, INSPECT_SNAPSHOT_COMPACT_BUDGET) &&
        (!Array.isArray(value) ||
          value.length <= INSPECT_SNAPSHOT_COMPACT_ARRAY_ITEMS))
    )
      continue;
    output[key] = compactValue(
      value,
      compactOptions(INSPECT_SNAPSHOT_COMPACT_ARRAY_ITEMS, 16 * 1024),
    );
    changed = true;
    notes[key] = Array.isArray(value)
      ? {
          total: value.length,
          retained: Math.min(
            value.length,
            INSPECT_SNAPSHOT_COMPACT_ARRAY_ITEMS,
          ),
        }
      : {};
  }

  if (!changed) return snapshot;
  output[INSPECT_SNAPSHOT_COMPACTED_KEY] = notes;
  return output;
}

/** Test hook for the exact compaction seam used by snapshot persistence. */
export function __compactSnapshotForTests(snapshot: unknown): unknown {
  return compactSnapshot(snapshot);
}

/** Async, atomic snapshot write (serialization happens HERE, at flush time — never in the hook). */
async function persistSnapshot(
  id: string,
  snapshot: unknown,
  entry: Omit<IndexEntry, "capturedAt"> & { capturedAt: number },
): Promise<void> {
  const dir = snapDir();
  await mkdirAsync(dir, { recursive: true });
  const path = joinPath(dir, `${sanitize(id)}.json`);
  const compact = compactSnapshot(snapshot);
  await writeFileAsync(
    `${path}.tmp`,
    JSON.stringify(compact, null, compact === snapshot ? 2 : 0),
    "utf8",
  );
  await renameAsync(`${path}.tmp`, path);
  await upsertIndexAsync(entry);
}

type DisabledKind = "command" | "prompt" | "skill" | "extension" | "theme";
type DisabledScope = "user" | "project";
type DisabledItem = {
  kind: DisabledKind;
  name: string;
  displayName: string;
  description: string;
  source: string;
  scope: DisabledScope;
  settingsPath: string;
  path: string;
  reason: string;
  resourceKind: ResourceKind;
  baseDir: string;
};

const AGENT_DIR = joinPath(homedir(), ".pi", "agent");
const SETTINGS_PATH = joinPath(AGENT_DIR, "settings.json");

type ResourceKind = "skills" | "prompts" | "extensions" | "themes";
const RESOURCE_KINDS: readonly ResourceKind[] = [
  "skills",
  "prompts",
  "extensions",
  "themes",
];

const KIND_MAP: Record<
  ResourceKind,
  { kind: DisabledKind; display: (n: string) => string }
> = {
  prompts: { kind: "prompt", display: (n) => `/${n}` },
  skills: { kind: "skill", display: (n) => `/skill:${n}` },
  extensions: { kind: "extension", display: (n) => n },
  themes: { kind: "theme", display: (n) => n },
};

function sourceLabel(source: string): string {
  if (source.startsWith("npm:")) return source.slice(4);
  const norm = source.replace(/\\/g, "/").replace(/\/$/, "");
  return norm.split("/").pop() ?? norm;
}

const describeCache = new Map<string, { mtimeMs: number; desc: string }>();

function describeFromPath(path: string): string {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return "";
  }
  const cached = describeCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs) return cached.desc;
  let desc = "";
  try {
    const { frontmatter, body } = parseFrontmatter<{ description?: string }>(
      readFileSync(path, "utf8"),
    );
    desc =
      typeof frontmatter.description === "string" && frontmatter.description
        ? frontmatter.description
        : (body
            .split(/\r?\n/)
            .find((l) => l.trim() && !l.trim().startsWith("#"))
            ?.trim()
            .slice(0, 240) ?? "");
  } catch {}
  describeCache.set(path, { mtimeMs, desc });
  return desc;
}

function nameFromPath(kind: ResourceKind, path: string): string {
  const norm = path.replace(/\\/g, "/");
  const base = norm.split("/").pop() ?? norm;
  if (kind === "skills" && /^SKILL\.md$/i.test(base)) {
    const parts = norm.split("/");
    return parts[parts.length - 2] ?? base;
  }
  return base.replace(/\.(md|ts|js|mjs|cjs|json|toml|ya?ml)$/i, "");
}

function buildItemFromResource(
  kind: ResourceKind,
  r: ResolvedResource,
  sessionCwd: string,
): DisabledItem {
  const md = r.metadata;
  const scope: DisabledScope = md.scope === "project" ? "project" : "user";
  const label = md.origin === "package" ? sourceLabel(md.source) : scope;
  const name = nameFromPath(kind, r.path);
  const cfg = KIND_MAP[kind];
  return {
    kind: cfg.kind,
    name,
    displayName: cfg.display(name),
    description: describeFromPath(r.path),
    source: label,
    scope,
    settingsPath:
      scope === "project"
        ? joinPath(sessionCwd, ".pi", "settings.json")
        : SETTINGS_PATH,
    path: r.path,
    reason: md.source,
    resourceKind: kind,
    baseDir: md.baseDir ?? AGENT_DIR,
  };
}

type ResourceListing = { disabled: DisabledItem[]; pending: DisabledItem[] };
type ResolvedBundle = Partial<Record<ResourceKind, ResolvedResource[]>>;

/**
 * The expensive package scan, memoized ONCE per process per cwd in the
 * globalThis side-table (Perf M1: it used to run on EVERY capture —
 * i.e. every LLM request). A failed resolve is NOT cached (the next
 * capture retries). `invalidateDiscoveryCache()` drops the cache after a
 * settings toggle so the next capture sees the fresh resolution.
 */
function resolvePackagesOnce(cwd: string): Promise<ResolvedBundle | null> {
  const st = inspectState();
  let p = st.discoveryCache.get(cwd);
  if (!p) {
    p = doResolvePackages(cwd).then((r) => {
      if (r === null) st.discoveryCache.delete(cwd);
      return r;
    });
    st.discoveryCache.set(cwd, p);
  }
  return p;
}

async function doResolvePackages(cwd: string): Promise<ResolvedBundle | null> {
  const sm = SettingsManager.create(cwd, AGENT_DIR);
  const pm = new DefaultPackageManager({
    cwd,
    agentDir: AGENT_DIR,
    settingsManager: sm,
  });
  try {
    return (await pm.resolve(async () => "skip")) as ResolvedBundle;
  } catch (e: unknown) {
    console.warn(
      `pi-inspect: package resolve failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return null;
  }
}

/** Drop the per-process package-resolution cache (after a settings toggle). */
function invalidateDiscoveryCache(): void {
  inspectState().discoveryCache.clear();
}

/**
 * Cheap derivation over the CACHED resolution: only the disabled/pending
 * sets (activePaths-dependent) are recomputed per capture; the resolve
 * itself happens at most once per process.
 */
async function discoverFromPackages(
  cwd: string | null,
  activePaths: Set<string>,
): Promise<ResourceListing> {
  const sessionCwd = cwd ?? process.cwd();
  const resolved = await resolvePackagesOnce(sessionCwd);
  if (!resolved) return { disabled: [], pending: [] };

  const disabledByPath = new Map<string, DisabledItem>();
  const pendingByPath = new Map<string, DisabledItem>();
  // Pending detection only makes sense for resources with a 1:1 path→command mapping.
  // Extensions register tools at different paths, themes don't appear as commands at all.
  const PENDABLE: ReadonlySet<ResourceKind> = new Set(["skills", "prompts"]);
  for (const kind of RESOURCE_KINDS) {
    const list = (resolved[kind] ?? []) as ResolvedResource[];
    for (const r of list) {
      const item = buildItemFromResource(kind, r, sessionCwd);
      if (!r.enabled) {
        disabledByPath.set(r.path, item);
      } else if (
        PENDABLE.has(kind) &&
        !activePaths.has(r.path.replace(/\\/g, "/").toLowerCase())
      ) {
        // Resolved-enabled but pi's boot-frozen command map doesn't have it yet.
        pendingByPath.set(r.path, item);
      }
    }
  }
  return {
    disabled: [...disabledByPath.values()],
    pending: [...pendingByPath.values()],
  };
}

type ToggleRequest = {
  id: string;
  ts: number;
  action: "enable" | "disable";
  resourceKind: ResourceKind;
  path: string;
  scope: DisabledScope;
};

function normPath(p: string): string {
  return resolvePath(p).replace(/\\/g, "/").toLowerCase();
}

function ensureReqDir(): void {
  mkdirSync(reqDir(), { recursive: true });
}

function sweepStaleRequests(): void {
  const dir = reqDir();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const f of entries) {
    const full = joinPath(dir, f);
    try {
      const st = statSync(full);
      if (now - st.mtimeMs > REQ_STALE_MS) unlinkSync(full);
    } catch {}
  }
}

// Mirrors the toggle logic in pi-coding-agent's ConfigSelectorComponent
// (modes/interactive/components/config-selector.js). Strips any existing
// `+`/`-`/`!` entries for the pattern, then appends the new one.
function applyPattern(
  arr: string[],
  pattern: string,
  enabled: boolean,
): string[] {
  const filtered = arr.filter((p) => {
    const stripped =
      p.startsWith("!") || p.startsWith("+") || p.startsWith("-")
        ? p.slice(1)
        : p;
    return stripped !== pattern;
  });
  filtered.push(enabled ? `+${pattern}` : `-${pattern}`);
  return filtered;
}

/** SettingsManager path setters keyed by resource kind and scope. */
type SetterName =
  | "setSkillPaths"
  | "setProjectSkillPaths"
  | "setPromptTemplatePaths"
  | "setProjectPromptTemplatePaths"
  | "setExtensionPaths"
  | "setProjectExtensionPaths"
  | "setThemePaths"
  | "setProjectThemePaths";

async function processToggleRequest(
  req: ToggleRequest,
  sessionCwd: string,
): Promise<void> {
  const sm = SettingsManager.create(sessionCwd, AGENT_DIR);
  const pm = new DefaultPackageManager({
    cwd: sessionCwd,
    agentDir: AGENT_DIR,
    settingsManager: sm,
  });
  const resolved = await pm.resolve(async () => "skip");
  const list = resolved[req.resourceKind] as ResolvedResource[];
  const target = list.find((r) => normPath(r.path) === normPath(req.path));
  if (!target) throw new Error(`resource not in resolution: ${req.path}`);
  const md = target.metadata;
  const enabled = req.action === "enable";
  const scope: DisabledScope = md.scope === "project" ? "project" : "user";

  if (md.origin === "package") {
    const baseDir = md.baseDir ?? dirname(target.path);
    const pattern = relativePath(baseDir, target.path);
    const settings =
      scope === "project" ? sm.getProjectSettings() : sm.getGlobalSettings();
    const packages = [...(settings.packages ?? [])];
    const idx = packages.findIndex(
      (p) => (typeof p === "string" ? p : p.source) === md.source,
    );
    if (idx < 0) throw new Error(`package not found in settings: ${md.source}`);
    let pkg = packages[idx];
    if (typeof pkg === "string") {
      pkg = { source: pkg };
      packages[idx] = pkg;
    }
    const arrayKey = req.resourceKind;
    const current = pkg[arrayKey] ?? [];
    const updated = applyPattern(current, pattern, enabled);
    pkg[arrayKey] = updated.length > 0 ? updated : undefined;
    const hasFilters = (
      ["extensions", "skills", "prompts", "themes"] as const
    ).some((k) => pkg[k] !== undefined);
    if (!hasFilters) packages[idx] = pkg.source;
    if (scope === "project") sm.setProjectPackages(packages);
    else sm.setPackages(packages);
    await sm.flush();
    return;
  }

  // top-level
  const baseDir = scope === "project" ? joinPath(sessionCwd, ".pi") : AGENT_DIR;
  const pattern = relativePath(baseDir, target.path);
  const settings =
    scope === "project" ? sm.getProjectSettings() : sm.getGlobalSettings();
  const current = settings[req.resourceKind] ?? [];
  const updated = applyPattern(current, pattern, enabled);
  const setters: Record<
    ResourceKind,
    { user: SetterName; project: SetterName }
  > = {
    skills: { user: "setSkillPaths", project: "setProjectSkillPaths" },
    prompts: {
      user: "setPromptTemplatePaths",
      project: "setProjectPromptTemplatePaths",
    },
    extensions: {
      user: "setExtensionPaths",
      project: "setProjectExtensionPaths",
    },
    themes: { user: "setThemePaths", project: "setProjectThemePaths" },
  };
  sm[setters[req.resourceKind][scope]](updated);
  await sm.flush();
}

type SessionCaptureState = {
  systemPromptOptions?: BuildSystemPromptOptions;
  providerPayload?: unknown;
};

let lastCtx: ExtensionContext | null = null;
let reqWatcher: FSWatcher | null = null;
const recentlyHandled = new Set<string>();

// ---------------------------------------------------------------------------
// Shared mutable state: the globalThis side-table (REQUIRED repo pattern —
// see the file header and _shared/subprocess.ts / _shared/evidence-store.ts:
// pi's per-extension jiti loader hands each importer its own module
// instance, so module-scope state is silently per-copy).
// ---------------------------------------------------------------------------
const INSPECT_STATE_GLOBAL_KEY = "__littleCoderInspectState";

type InspectSharedState = {
  /** Any /inspect command use in this process flips this — the "a viewer
   * consumer exists" interest signal that arms per-event capture. */
  engaged: boolean;
  /** Latest references (never serialized copies) per session id. */
  sessionState: Map<string, SessionCaptureState>;
  /** Sessions with an unwritten capture; the flush drains this. */
  dirty: Map<string, SnapshotContext>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** Package resolution memo, keyed by cwd (once per process). */
  discoveryCache: Map<string, Promise<ResolvedBundle | null>>;
};

function inspectState(): InspectSharedState {
  const g = globalThis as Record<string, unknown>;
  let st = g[INSPECT_STATE_GLOBAL_KEY] as InspectSharedState | undefined;
  if (
    !st ||
    !(st.sessionState instanceof Map) ||
    !(st.dirty instanceof Map) ||
    !(st.discoveryCache instanceof Map)
  ) {
    st = {
      engaged: false,
      sessionState: new Map(),
      dirty: new Map(),
      flushTimer: null,
      discoveryCache: new Map(),
    };
    g[INSPECT_STATE_GLOBAL_KEY] = st;
  }
  return st;
}

/**
 * Test hook: the shared backing state — the identical object stored on
 * `globalThis.__littleCoderInspectState` (same seam as
 * `__getEvidenceStore()` / `__getSubprocessRegistry()`).
 */
export function __getInspectState(): InspectSharedState {
  return inspectState();
}

/** Env opt-in: LITTLE_CODER_INSPECT_CAPTURE=1 (0/false/off/no disable). */
function envCaptureOptIn(): boolean {
  const v = process.env.LITTLE_CODER_INSPECT_CAPTURE;
  if (v === undefined) return false;
  const s = v.trim().toLowerCase();
  return s !== "" && s !== "0" && s !== "false" && s !== "off" && s !== "no";
}

/**
 * Capture is armed by EXPLICIT OPT-IN (env) or by IMPLICIT INTEREST (any
 * /inspect command use in this process). Default: disabled — the hooks
 * then do zero serialization and zero fs work (Perf M1 fix).
 */
function captureEnabled(): boolean {
  return envCaptureOptIn() || inspectState().engaged;
}

function stateForSession(id: string): SessionCaptureState {
  const st = inspectState();
  let state = st.sessionState.get(id);
  if (!state) {
    state = {};
    st.sessionState.set(id, state);
    // In-memory cap (payloads are retained by reference — dropping the
    // oldest tracked sessions bounds that growth, Perf M1).
    while (st.sessionState.size > MAX_TRACKED_SESSIONS) {
      const oldest = st.sessionState.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      st.sessionState.delete(oldest);
      st.dirty.delete(oldest);
    }
  }
  return state;
}

function dropSessionCaptureState(id: string): void {
  const st = inspectState();
  st.sessionState.delete(id);
  st.dirty.delete(id);
}

// ---------------------------------------------------------------------------
// Coalesced async flush. Hooks only ever store references and (re)arm one
// unref'd debounce timer; serialization + writes happen on the flush chain
// via node:fs/promises — never synchronously inside an event handler. An
// N-request burst inside the debounce window produces ONE write per session.
// ---------------------------------------------------------------------------
let flushChain: Promise<unknown> = Promise.resolve();

function scheduleAutoCapture(ctx: SnapshotContext, id: string): void {
  const st = inspectState();
  st.dirty.set(id, ctx);
  if (st.flushTimer) return; // one pending flush covers the whole burst
  const t = setTimeout(() => {
    st.flushTimer = null;
    void flushDirtyCaptures();
  }, FLUSH_DEBOUNCE_MS);
  // Never pin the event loop (print-mode subagent children must exit; same
  // contract as the request watcher below).
  t.unref();
  st.flushTimer = t;
}

function flushDirtyCaptures(): Promise<unknown> {
  flushChain = flushChain.then(async () => {
    const st = inspectState();
    const pending = [...st.dirty.entries()];
    st.dirty.clear();
    for (const [, ctx] of pending) {
      try {
        await captureSnapshot(ctx);
      } catch (e: unknown) {
        console.warn(
          `pi-inspect: provider snapshot failed: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    }
  });
  return flushChain;
}

/** Cancel any pending debounce timer and await all queued writes. */
async function flushPendingCaptures(): Promise<void> {
  const st = inspectState();
  if (st.flushTimer) {
    clearTimeout(st.flushTimer);
    st.flushTimer = null;
  }
  await flushDirtyCaptures();
}

/** Test hook: deterministically drain the coalesced write queue. */
export async function __drainForTests(): Promise<void> {
  await flushPendingCaptures();
}

async function handleRequestFile(full: string): Promise<void> {
  if (recentlyHandled.has(full)) return;
  recentlyHandled.add(full);
  setTimeout(() => recentlyHandled.delete(full), 5000);

  let raw: string;
  try {
    raw = readFileSync(full, "utf8");
  } catch {
    return;
  }
  if (!raw.trim()) return;
  let req: ToggleRequest;
  try {
    req = JSON.parse(raw) as ToggleRequest;
  } catch (e: unknown) {
    console.warn(
      `pi-inspect: bad request file ${full}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    try {
      renameSync(full, `${full}.err.json`);
    } catch {}
    return;
  }

  const cwd = lastCtx?.sessionManager?.getCwd?.() ?? process.cwd();
  try {
    await processToggleRequest(req, cwd);
    try {
      unlinkSync(full);
    } catch {}
    // The settings just changed: drop the per-process resolution memo so
    // the re-capture below reflects the toggle. A toggle request file IS an
    // interest signal (a dashboard drove it), so this re-capture is
    // deliberate and not gated on `captureEnabled()`.
    invalidateDiscoveryCache();
    if (lastCtx) await captureSnapshot(lastCtx);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    console.warn(`pi-inspect: toggle failed: ${message}`);
    try {
      writeFileSync(
        `${full}.err.json`,
        JSON.stringify({ error: message, req }, null, 2),
      );
      unlinkSync(full);
    } catch {}
  }
}

function setupRequestWatcher(): void {
  const dir = reqDir();
  ensureReqDir();
  sweepStaleRequests();
  // Drain orphans at startup
  try {
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".err.json") || !f.endsWith(".json")) continue;
      void handleRequestFile(joinPath(dir, f));
    }
  } catch {}
  if (reqWatcher) return;
  try {
    reqWatcher = fsWatch(dir, (_event, filename) => {
      if (!filename) return;
      const name = String(filename);
      if (!name.endsWith(".json") || name.endsWith(".err.json")) return;
      const full = joinPath(dir, name);
      try {
        statSync(full);
      } catch {
        return;
      }
      void handleRequestFile(full);
    });
    // A ref'd FSWatcher pins the Node event loop forever. Every pi process
    // loads this extension — including transient print-mode subagent
    // children (`--mode json -p`), which must EXIT after agent_settled.
    // An unref'd watcher still fires while the process is alive (the
    // interactive session has other ref'd handles) but cannot keep a
    // print-mode child alive after its work is done.
    reqWatcher.unref();
    // A requests dir deleted out from under the watcher (cleanup, tests)
    // emits 'error' on the FSWatcher — without a listener that is an
    // uncaught exception in EVERY pi process that loaded this extension.
    reqWatcher.on("error", () => {
      reqWatcher = null;
    });
  } catch (e: unknown) {
    console.warn(
      `pi-inspect: request watcher failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

/**
 * Minimal structural shape of the pi event/command context needed for
 * snapshotting. The runtime context may expose more than the library's
 * ExtensionContext type (e.g. getModel), so all access stays defensive.
 */
type SnapshotContext = {
  sessionManager?: {
    getSessionId?: () => string | undefined;
    getCwd?: () => string | undefined;
    getSessionName?: () => string | undefined;
    getEntries?: () => unknown;
  } | null;
  getModel?: () => { id?: string } | null | undefined;
  getSystemPrompt?: () => string;
};

async function captureSnapshot(
  ctx: SnapshotContext,
  extra: Partial<SessionCaptureState> = {},
): Promise<{ id: string; entry: IndexEntry } | null> {
  const sm = ctx.sessionManager;
  const id = sm?.getSessionId?.();
  if (!id) return null;
  const cwd = sm?.getCwd?.() ?? null;
  const name = sm?.getSessionName?.() ?? null;
  const model = ctx.getModel?.()?.id ?? null;
  const systemPrompt =
    typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : null;
  const sessionEntries =
    typeof sm?.getEntries === "function" ? sm.getEntries() : null;
  const sessionState = stateForSession(id);
  if (extra.systemPromptOptions !== undefined)
    sessionState.systemPromptOptions = extra.systemPromptOptions;
  if (extra.providerPayload !== undefined)
    sessionState.providerPayload = extra.providerPayload;
  const systemPromptOptions = sessionState.systemPromptOptions ?? null;
  const providerPayload = sessionState.providerPayload ?? null;
  const pi = piRef;
  const commands =
    typeof pi?.getCommands === "function" ? pi.getCommands() : [];
  const tools = typeof pi?.getAllTools === "function" ? pi.getAllTools() : [];
  const activeTools =
    typeof pi?.getActiveTools === "function" ? pi.getActiveTools() : [];
  const activePaths = new Set<string>();
  for (const c of commands) {
    const p = c?.sourceInfo?.path;
    if (typeof p === "string")
      activePaths.add(p.replace(/\\/g, "/").toLowerCase());
  }
  for (const t of tools) {
    const p = t?.sourceInfo?.path;
    if (typeof p === "string")
      activePaths.add(p.replace(/\\/g, "/").toLowerCase());
  }
  const { disabled: disabledItems, pending: pendingItems } =
    await discoverFromPackages(cwd, activePaths);
  const capturedAt = Date.now();
  const snap = {
    sessionId: id,
    sessionName: name,
    cwd,
    model,
    systemPrompt,
    systemPromptOptions,
    providerPayload,
    sessionEntries,
    commands,
    tools,
    activeTools,
    disabledItems,
    pendingItems,
    capturedAt,
  };
  try {
    await persistSnapshot(id, snap, { id, cwd, name, model, capturedAt });
  } catch (e: unknown) {
    console.warn(
      `pi-inspect: snapshot write failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return null;
  }
  return { id, entry: { id, cwd, name, model, capturedAt } };
}

async function openWebTarget(target: string): Promise<void> {
  await openFn(target);
}

async function openAppTarget(target: string): Promise<"app" | "web" | null> {
  const candidates = [apps.chrome, apps.edge];
  if (!isWsl || (await canAccessPowerShell())) {
    candidates.push(apps.browser);
  }
  for (const name of candidates) {
    try {
      await openFn(target, { app: { name, arguments: [`--app=${target}`] } });
      return "app";
    } catch {}
  }
  try {
    await openWebTarget(target);
    return "web";
  } catch {
    return null;
  }
}

// In-flight start promise: overlapping calls (a re-typed `/inspect start`,
// or `restart`→`start` within the ~0.5-2 s startup window) share ONE
// attempt. Without this, two calls can both pass the free-port probe and
// double-spawn: exactly one spawn dies with EADDRINUSE, and if the
// RECORDED spawn is the loser its exit handler clears the bookkeeping —
// leaving the surviving server unrecorded, so session_shutdown (which
// kills only the recorded server handle) kills nothing and the server
// outlives the session.
let starting: Promise<boolean> | null = null;

export function startServer(
  notify: (m: string, l?: "info" | "error") => void,
): Promise<boolean> {
  if (starting) return starting;
  // Assigned synchronously before doStartServer suspends, so a second call
  // in the same tick (or any later tick until the first settles) shares it.
  starting = doStartServer(notify).finally(() => {
    starting = null;
  });
  return starting;
}

async function doStartServer(
  notify: (m: string, l?: "info" | "error") => void,
): Promise<boolean> {
  if (await probePort(port)) return true;
  lastStderr = "";
  // The server is the one node process spawned OUTSIDE the launcher/runner, so it takes the same resolved cap flag explicitly to keep the whole-tree cap claim in docs/architecture.md true.
  const capArg = heapCapArg();
  const spawned = startSubprocess(
    process.execPath,
    capArg ? [capArg, serverPath] : [serverPath],
    {
      name: "pi-inspect server",
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
      windowsHide: true,
    },
  ).child;
  child = spawned;
  child.stderr?.on("data", (b) => {
    lastStderr += b.toString();
  });
  spawned.on("exit", () => {
    // The server died on its own (crash/OOM/manual stop): clear the auto-stop
    // record so session_shutdown never signals a dead process (whose pid the
    // OS may since have recycled). Guarded on identity so a lingering server
    // from a previous (re)start cannot clobber a newer server's record.
    if (child === spawned) child = null;
    if (startedChild === spawned) startedChild = null;
  });
  // Record the handle SEPARATELY from `child`: both the manual stop and the
  // exit handler null `child`, but session_shutdown kills via the recorded
  // handle. Only set on the free-port spawn path — a pre-existing server
  // (early return above) is never recorded, hence never killed by us. The
  // handle (not a pid number) is safe to keep even before the child's pid
  // is assigned: kill() on an unspawned/exited child is a no-op.
  startedChild = spawned;
  if (!(await waitForPort(port))) {
    notify(
      `pi-inspect failed to start.\n${lastStderr.slice(-500) || "(no stderr)"}`,
      "error",
    );
    return false;
  }
  child.stderr?.removeAllListeners("data");
  child.stderr?.resume();
  child.unref();
  return true;
}

async function stopServer(
  notify: (m: string, l?: "info" | "error") => void,
): Promise<void> {
  if (child) child.kill("SIGINT");
  child = null;
  if (await probePort(port)) {
    const pids = findPidsOnPort(port);
    for (const pid of pids) killPid(pid);
    await new Promise((r) => setTimeout(r, 300));
  }
  notify("pi-inspect stopped");
}

/** Test hook: reset the auto-stop + capture bookkeeping (unit tests). */
export function __resetInspectForTests(): void {
  child = null;
  lastStderr = "";
  startedChild = null;
  starting = null;
  const st = inspectState();
  st.engaged = false;
  if (st.flushTimer) {
    clearTimeout(st.flushTimer);
    st.flushTimer = null;
  }
  st.dirty.clear();
  st.sessionState.clear();
  st.discoveryCache.clear();
}

const SUBCOMMANDS = [
  "start",
  "stop",
  "restart",
  "status",
  "open",
  "list",
  "snapshot",
] as const;
type Sub = (typeof SUBCOMMANDS)[number];
const OPEN_TARGETS = ["web", "app"] as const;

function showHelp(notify: (m: string, l?: "info" | "error") => void) {
  notify(
    [
      "Usage: /inspect <command>",
      "",
      "  start              Start the dashboard server",
      "  stop               Stop the dashboard server",
      "  restart            Restart the dashboard server",
      "  status             Show server status",
      "  open web           Open dashboard in browser (default)",
      "  open app           Open dashboard as PWA window",
      "  list               List captured session snapshots",
      "  snapshot           Re-capture the current session now",
      "",
      "Bare `/inspect` ensures the server is running and opens the current session.",
      "`/inspect <sessionId>` opens a specific past session.",
      "Using /inspect also enables live per-request capture in this process;",
      "force it from the start with LITTLE_CODER_INSPECT_CAPTURE=1.",
    ].join("\n"),
  );
}

export default function inspectExtension(pi: ExtensionAPI) {
  piRef = pi;
  setupRequestWatcher();
  // All three event hooks are gated on `captureEnabled()` (Perf M1): with
  // nobody consuming the data, the per-LLM-request cost is a boolean test
  // — no serialization, no fs, no package discovery, no store traversal.
  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    const id = ctx.sessionManager?.getSessionId?.();
    if (id) dropSessionCaptureState(id);
    if (!captureEnabled()) return;
    await captureSnapshot(ctx);
  });
  // session_start fires before all extensions register their tools/commands.
  // before_agent_start fires after the user's first prompt with the fully assembled state — re-capture then.
  pi.on("before_agent_start", async (event, ctx) => {
    lastCtx = ctx;
    if (!captureEnabled()) return;
    const id = ctx.sessionManager?.getSessionId?.();
    if (id) {
      const state = stateForSession(id);
      state.systemPromptOptions = event.systemPromptOptions;
      state.providerPayload = null;
    }
    await captureSnapshot(ctx);
  });
  pi.on("before_provider_request", (event, ctx) => {
    lastCtx = ctx;
    if (!captureEnabled()) return;
    const id = ctx.sessionManager?.getSessionId?.();
    if (!id) return;
    // Hot path: store the payload REFERENCE and schedule a debounced
    // async flush. Nothing is serialized or written here; a burst of N
    // requests coalesces into one write (see flushDirtyCaptures).
    stateForSession(id).providerPayload = event.payload;
    scheduleAutoCapture(ctx, id);
  });

  // Auto-stop on session end: kill ONLY the server this session spawned
  // (via the retained ChildProcess handle — no pid lookup, no port scan) so
  // an externally started :5462 server is never touched. Manual /inspect
  // stop keeps the port-scan backstop.
  pi.on("session_shutdown", async () => {
    // Durability boundary: drain the coalesced capture queue before exit
    // (a crash BEFORE this point can lose the last <FLUSH_DEBOUNCE_MS of
    // captures — the trade made for async writes), then release this
    // session's tracked state (memory cap).
    try {
      await flushPendingCaptures();
    } catch {}
    const sid = lastCtx?.sessionManager?.getSessionId?.();
    if (sid) dropSessionCaptureState(sid);
    const proc = startedChild;
    startedChild = null;
    if (!proc) return; // nothing spawned, or the server already exited (the
    // exit handler cleared the record on identity)
    // The retained handle IS the process identity: it is bound to the
    // specific process we spawned, not to a reusable pid number. The OS
    // recycles a pid only after its owner exits — at which point our exit
    // handler clears `startedChild` once the exit event is processed — so
    // a non-null handle here points at OUR server except for the
    // millisecond-scale event gap (acknowledged at the escalation below).
    // No ps/PowerShell start-time probe (and no leaked server where those
    // probes are missing/unparseable).
    // First stage: a graceful close with a grace window. On POSIX the
    // retained handle delivers a real SIGINT. On Windows
    // ChildProcess.kill() is an unconditional terminate (there is no
    // graceful signal), so the first stage routes through killPid's
    // taskkill (no /F) branch instead — otherwise the SIGINT_GRACE_MS
    // window below would be a no-op there. proc.pid is still bound to OUR
    // server: the exit handler clears startedChild once the exit event is
    // processed, and the escalation below re-checks the handle's exit
    // state. Residual (accepted, same class as the old ps-gated SIGINT
    // note): exitCode/signalCode are set only when the async exit event is
    // processed, so a kill fired in the millisecond-scale gap between the
    // child's real exit and that event targets the raw pid — if the OS
    // recycled it inside the gap, the signal could reach the new holder.
    // Requires immediate recycling — far tighter than the old ps gate, which
    // leaked the real server whenever ps was broken.
    const pid = proc.pid; // hoisted: TS drops property-path narrowing across calls
    if (
      process.platform === "win32" &&
      typeof pid === "number" &&
      Number.isInteger(pid)
    ) {
      killPid(pid, "SIGINT"); // taskkill (no /F) on Windows
    } else {
      proc.kill("SIGINT");
    }
    await new Promise((r) => setTimeout(r, SIGINT_GRACE_MS)); // grace
    // Escalate only if it is still running. The handle's own exit state is
    // authoritative (exitCode/signalCode are null while alive). If the
    // check is stale — the child exited but the exit event is not yet
    // processed — the SIGKILL targets the raw pid: a no-op while the pid
    // is still ours or free, and (accepted residual, millisecond-scale gap
    // requiring immediate recycling) a possible hit on a recycled holder.
    // The old ps-etime gate traded that gap for leaking the real server
    // systematically wherever ps was missing or unparseable.
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL"); // still alive: hard kill via the same handle
    }
  });

  pi.registerCommand("inspect", {
    description:
      "pi-inspect dashboard: start | stop | restart | status | open web|app | list | snapshot. " +
      "Bare `/inspect` opens the current session; `/inspect <sessionId>` opens a specific session.",
    getArgumentCompletions: (prefix) => {
      const tokens = prefix.trim().split(/\s+/).filter(Boolean);
      if (tokens.length >= 1 && tokens[0] === "open") {
        const v = tokens[1] ?? "";
        return OPEN_TARGETS.filter((t) => t.startsWith(v)).map((t) => ({
          value: `open ${t}`,
          label: t,
        }));
      }
      return SUBCOMMANDS.filter((s) => s.startsWith(prefix)).map((s) => ({
        value: s,
        label: s,
      }));
    },
    handler: async (args, ctx) => {
      lastCtx = ctx;
      // Interest signal: anyone driving /inspect in this process is a
      // consumer — arm per-event capture for the rest of the session.
      inspectState().engaged = true;
      const notify = (m: string, l: "info" | "error" = "info") =>
        ctx.ui.notify(m, l);
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const first = tokens[0] as Sub | string | undefined;

      if (first === "help" || first === "--help" || first === "-h") {
        showHelp(notify);
        return;
      }

      if (first === "stop") return stopServer(notify);

      if (first === "status") {
        const up = await probePort(port);
        notify(up ? `running on ${url}` : "not running");
        return;
      }

      if (first === "start") {
        if (!(await startServer(notify))) return;
        await captureSnapshot(ctx);
        notify(`pi-inspect started → ${url}`);
        return;
      }

      if (first === "restart") {
        await stopServer(notify);
        await new Promise((r) => setTimeout(r, 200));
        if (!(await startServer(notify))) return;
        notify(`pi-inspect restarted → ${url}`);
        return;
      }

      if (first === "list") {
        const list = readIndex();
        if (!list.length) {
          notify("no snapshots yet — run /inspect to capture this session");
          return;
        }
        const sorted = [...list].sort((a, b) => b.capturedAt - a.capturedAt);
        const lines = sorted.map(
          (e) =>
            `  ${e.id}  ${e.name ?? "(no name)"}  cwd=${e.cwd ?? "?"}  model=${e.model ?? "?"}`,
        );
        notify(`pi-inspect snapshots:\n${lines.join("\n")}`);
        return;
      }

      if (first === "snapshot") {
        const r = await captureSnapshot(ctx);
        notify(
          r ? `snapshot captured: ${r.id}` : "no active session to snapshot",
          r ? "info" : "error",
        );
        return;
      }

      // `open [web|app]` and default (bare /inspect or /inspect <sessionId>)
      const isExplicitOpen = first === "open";
      const openTarget = (isExplicitOpen ? (tokens[1] ?? "web") : "web") as
        "web" | "app";

      if (!(await startServer(notify))) return;
      await captureSnapshot(ctx);

      const openId =
        !isExplicitOpen &&
        first &&
        !(SUBCOMMANDS as readonly string[]).includes(first)
          ? first // /inspect <sessionId>
          : (ctx.sessionManager?.getSessionId?.() ?? null);

      const target = openId
        ? `${url}/?session=${encodeURIComponent(openId)}`
        : url;

      // If a dashboard tab is already connected, ask it to navigate instead of opening a new window.
      if (!isExplicitOpen) {
        try {
          const r = await fetch(`${url}/api/focus`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ session: openId }),
          });
          const { delivered } = (await r.json()) as { delivered: number };
          if (delivered > 0) {
            notify(
              `focused existing dashboard → session ${openId ?? "(latest)"}`,
            );
            return;
          }
        } catch {}
      }

      if (openTarget === "app") {
        const launchMode = await openAppTarget(target);
        if (launchMode === "app") {
          notify(`opened ${target} (app)`);
          return;
        }
        if (launchMode === "web") {
          notify(`PWA mode unavailable; opened ${target} in browser`);
          return;
        }
        notify("Could not launch pi-inspect in app or browser mode", "error");
        return;
      }

      await openWebTarget(target);
      notify(`opened ${target}`);
    },
  });
}
