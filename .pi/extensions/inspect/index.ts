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
import { pidAlive } from "../_shared/concurrency.mjs";
// Same shared policy module the launcher and subagent runner use (see the
// module header there for the env knob and machine-derived default cap).
import { heapCapArg } from "../_shared/process-policy.mjs";

const inspectPackageRoot = resolvePath(
  fileURLToPath(new URL("../../../node_modules/pi-inspect/", import.meta.url)),
);
const serverPath = joinPath(inspectPackageRoot, "server.js");
const port = 5462;
const url = `http://localhost:${port}`;

const INSPECT_DIR = joinPath(homedir(), ".pi", "agent", "inspect");
const SNAP_DIR = joinPath(INSPECT_DIR, "snapshots");
const INDEX_PATH = joinPath(SNAP_DIR, "index.json");
const REQ_DIR = joinPath(INSPECT_DIR, "requests");
const REQ_STALE_MS = 60 * 60 * 1000; // 1 hour
// Grace between the session_shutdown SIGINT and the SIGKILL escalation —
// exported so tests can fast-forward the fixed window under fake timers.
export const SIGINT_GRACE_MS = 500;

let child: ChildProcess | null = null;
let lastStderr = "";
let piRef: ExtensionAPI | null = null;
// Auto-stop bookkeeping (session_shutdown): ONLY the server this process
// actually spawned on a free port is killed at shutdown — never the result
// of a port scan — so an externally started :5462 server is never touched.
let startedByThisSession = false;
let startedPid: number | null = null;
// Wall-clock ms captured just before the spawn — lets session_shutdown
// verify (via ps etime) the pid still hosts OUR server before SIGKILL.
let spawnedAtMs: number | null = null;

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

function readIndex(): IndexEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(INDEX_PATH, "utf8")) as {
      sessions?: IndexEntry[];
    };
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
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

function writeIndex(entries: IndexEntry[]): void {
  mkdirSync(SNAP_DIR, { recursive: true });
  writeFileSync(
    INDEX_PATH,
    JSON.stringify({ sessions: entries }, null, 2),
    "utf8",
  );
}

function upsertIndex(entry: IndexEntry): void {
  const list = readIndex().filter((e) => e.id !== entry.id);
  list.push(entry);
  writeIndex(list);
}

function writeSnapshot(id: string, snapshot: unknown): void {
  mkdirSync(SNAP_DIR, { recursive: true });
  writeFileSync(
    joinPath(SNAP_DIR, `${sanitize(id)}.json`),
    JSON.stringify(snapshot, null, 2),
    "utf8",
  );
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

async function discoverFromPackages(
  cwd: string | null,
  activePaths: Set<string>,
): Promise<ResourceListing> {
  const sessionCwd = cwd ?? process.cwd();
  const sm = SettingsManager.create(sessionCwd, AGENT_DIR);
  const pm = new DefaultPackageManager({
    cwd: sessionCwd,
    agentDir: AGENT_DIR,
    settingsManager: sm,
  });
  let resolved;
  try {
    resolved = await pm.resolve(async () => "skip");
  } catch (e: unknown) {
    console.warn(
      `pi-inspect: package resolve failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return { disabled: [], pending: [] };
  }

  const disabledByPath = new Map<string, DisabledItem>();
  const pendingByPath = new Map<string, DisabledItem>();
  // Pending detection only makes sense for resources with a 1:1 path→command mapping.
  // Extensions register tools at different paths, themes don't appear as commands at all.
  const PENDABLE: ReadonlySet<ResourceKind> = new Set(["skills", "prompts"]);
  for (const kind of RESOURCE_KINDS) {
    const list = resolved[kind] as ResolvedResource[];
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
  mkdirSync(REQ_DIR, { recursive: true });
}

function sweepStaleRequests(): void {
  let entries: string[];
  try {
    entries = readdirSync(REQ_DIR);
  } catch {
    return;
  }
  const now = Date.now();
  for (const f of entries) {
    const full = joinPath(REQ_DIR, f);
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
const captureStateBySession = new Map<string, SessionCaptureState>();
let reqWatcher: FSWatcher | null = null;
const recentlyHandled = new Set<string>();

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
  ensureReqDir();
  sweepStaleRequests();
  // Drain orphans at startup
  try {
    for (const f of readdirSync(REQ_DIR)) {
      if (f.endsWith(".err.json") || !f.endsWith(".json")) continue;
      void handleRequestFile(joinPath(REQ_DIR, f));
    }
  } catch {}
  if (reqWatcher) return;
  try {
    reqWatcher = fsWatch(REQ_DIR, (_event, filename) => {
      if (!filename) return;
      const name = String(filename);
      if (!name.endsWith(".json") || name.endsWith(".err.json")) return;
      const full = joinPath(REQ_DIR, name);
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
  } catch (e: unknown) {
    console.warn(
      `pi-inspect: request watcher failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

function stateForSession(id: string): SessionCaptureState {
  let state = captureStateBySession.get(id);
  if (!state) {
    state = {};
    captureStateBySession.set(id, state);
  }
  return state;
}

function clearSessionCaptureState(id: string): void {
  captureStateBySession.set(id, {});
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
    writeSnapshot(id, snap);
    upsertIndex({ id, cwd, name, model, capturedAt });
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
// kills only the recorded pid) kills nothing and the server outlives the
// session.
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
  // Captured BEFORE startSubprocess so it predates the actual process start
  // (the SIGKILL-escalation start-time check compares ps etime against it).
  const spawnedAt = Date.now();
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
    // bookkeeping so session_shutdown never signals a stale pid — the OS may
    // have recycled it, and the SIGKILL escalation would hit an unrelated
    // process. Guarded on identity so a lingering server from a previous
    // (re)start cannot clobber a newer server's bookkeeping.
    if (child === spawned) child = null;
    if (startedPid === spawned.pid) {
      startedByThisSession = false;
      startedPid = null;
      spawnedAtMs = null;
    }
  });
  // Record the pid SEPARATELY from `child`: the exit handler above nulls
  // `child`, and the session_shutdown kill path needs the pid afterwards.
  // Only set on the free-port spawn path — a pre-existing server (early
  // return above) is never recorded, hence never killed by us.
  if (child?.pid !== undefined) {
    startedByThisSession = true;
    startedPid = child.pid;
    spawnedAtMs = spawnedAt;
  }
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

/** ps(1) etime format: "[[dd-]hh:]mm:ss" — days optional, hours unbounded, minutes/seconds two digits. Returns whole seconds or null when unparseable. */
export function parseEtimeSeconds(s: string): number | null {
  const dayMatch = /^(\d+)-/.exec(s);
  const rest = dayMatch ? s.slice(dayMatch[0].length) : s;
  const parts = rest.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.length === 2) {
    const [m, sec] = nums; // "mm:ss" — both 0..59
    if (m >= 60 || sec >= 60) return null;
    return m * 60 + sec;
  }
  const [h, m, sec] = nums; // "hh:mm:ss" — hours unbounded
  if (m >= 60 || sec >= 60) return null;
  const days = dayMatch ? Number(dayMatch[1]) : 0;
  return ((days * 24 + h) * 60 + m) * 60 + sec;
}

const PID_START_TOLERANCE_MS = 5_000; // ps etime has 1s resolution + node spawn latency

/**
 * win32 start-time probe: PowerShell 5.1 ships with every supported
 * Windows, and Get-Process reports the CURRENT process holding <pid> —
 * the same "who owns this pid right now" signal the POSIX etime probe
 * uses. Returns the process's start time (ms, UTC) or null: the pid is
 * gone (catch -> exit 1 -> empty stdout), powershell is missing, or the
 * output is unparseable. `pid` is a number taken from the recorded spawn
 * (never user input), so string interpolation into the command is safe.
 */
function win32PidStartMs(pid: number): number | null {
  const out = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `try { (Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString("o") } catch { exit 1 }`,
    ],
    { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
  );
  const raw = out?.stdout?.toString().trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Verify (best effort) that the pid still hosts the server THIS session
 * spawned, before the SIGKILL escalation: after the server dies the OS
 * may recycle the pid, and SIGKILL'ing an unrelated recycled process is
 * worse than leaking a stubborn one. `ps -o etime=` (Linux/macOS) gives
 * the elapsed time of whatever now holds <pid>; `powershell Get-Process`
 * (win32) gives the start time of whatever now holds <pid>; in both
 * cases, if the implied start time is farther than PID_START_TOLERANCE_MS
 * from our recorded spawn time, it is not our server. Fails SAFE: pid
 * gone / probe missing / unparseable output -> false (skip the kill,
 * warn on unexpected failure).
 */
export function pidStartMatchesSpawn(
  pid: number,
  spawnedAtMs: number,
): boolean {
  if (process.platform === "win32") {
    // Same fail-safe contract as the POSIX path below: any probe failure
    // skips the kill rather than risking an unverified pid.
    try {
      const startMs = win32PidStartMs(pid);
      if (startMs === null) return false;
      return Math.abs(startMs - spawnedAtMs) <= PID_START_TOLERANCE_MS;
    } catch (e) {
      console.warn(
        `pi-inspect: pid start-time check failed for pid ${pid}: ${
          e instanceof Error ? e.message : String(e)
        } — skipping SIGKILL escalation`,
      );
      return false;
    }
  }
  try {
    const out = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    const raw = out?.stdout?.toString().trim();
    if (!raw) return false; // the pid is already gone — nothing to kill
    const secs = parseEtimeSeconds(raw);
    if (secs === null) {
      console.warn(
        `pi-inspect: unrecognized ps etime output "${raw}" for pid ${pid} — skipping SIGKILL escalation`,
      );
      return false;
    }
    const approxStartMs = Date.now() - secs * 1000;
    return Math.abs(approxStartMs - spawnedAtMs) <= PID_START_TOLERANCE_MS;
  } catch (e) {
    console.warn(
      `pi-inspect: pid start-time check failed for pid ${pid}: ${
        e instanceof Error ? e.message : String(e)
      } — skipping SIGKILL escalation`,
    );
    return false;
  }
}

/** Test hook: reset the auto-stop bookkeeping (session_shutdown tests). */
export function __resetInspectForTests(): void {
  child = null;
  lastStderr = "";
  startedByThisSession = false;
  startedPid = null;
  spawnedAtMs = null;
  starting = null;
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
    ].join("\n"),
  );
}

export default function inspectExtension(pi: ExtensionAPI) {
  piRef = pi;
  setupRequestWatcher();
  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    const id = ctx.sessionManager?.getSessionId?.();
    if (id) clearSessionCaptureState(id);
    await captureSnapshot(ctx);
  });
  // session_start fires before all extensions register their tools/commands.
  // before_agent_start fires after the user's first prompt with the fully assembled state — re-capture then.
  pi.on("before_agent_start", async (event, ctx) => {
    lastCtx = ctx;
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
    const id = ctx.sessionManager?.getSessionId?.();
    if (id) stateForSession(id).providerPayload = event.payload;
    void captureSnapshot(ctx).catch((e: unknown) => {
      console.warn(
        `pi-inspect: provider snapshot failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    });
  });

  // Auto-stop on session end: kill ONLY the server this session spawned
  // (the recorded pid — no port scan) so an externally started :5462 server
  // is never touched. Manual /inspect stop keeps the port-scan backstop.
  pi.on("session_shutdown", async () => {
    if (!startedByThisSession) return;
    const pid = startedPid;
    const spawnedAt = spawnedAtMs;
    startedByThisSession = false;
    startedPid = null;
    spawnedAtMs = null;
    if (pid === null) return;
    // Residual (accepted, reviewed): this SIGINT is not itself ps-etime
    // verified. The main stale-pid case — the server dying mid-session — is
    // already handled: the exit handler above clears startedByThisSession /
    // startedPid on identity, so shutdown returns before any signal. What
    // remains is the millisecond window between this read and the kill, in
    // which the pid would have to die AND be recycled; SIGINT (a soft
    // signal to a same-user process) is the least-impactful signal to send
    // blind, and gating it on ps availability would risk leaking a real
    // server where ps is broken. The harder SIGKILL below IS etime-verified.
    killPid(pid, "SIGINT"); // SIGINT (taskkill on Windows) — the recorded pid, no port scan
    await new Promise((r) => setTimeout(r, SIGINT_GRACE_MS)); // grace
    // Escalate only if still alive AND (best effort) verified to still be
    // our server: the OS may have recycled the pid in the meantime, and
    // SIGKILL'ing an unrelated process is worse than leaking a stubborn one.
    if (
      pidAlive(pid) &&
      spawnedAt !== null &&
      pidStartMatchesSpawn(pid, spawnedAt)
    ) {
      killPid(pid, "SIGKILL"); // still alive AND verified to be our server: SIGKILL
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

      let openId: string | null = null;
      if (
        !isExplicitOpen &&
        first &&
        !(SUBCOMMANDS as readonly string[]).includes(first)
      ) {
        openId = first; // /inspect <sessionId>
      } else {
        openId = ctx.sessionManager?.getSessionId?.() ?? null;
      }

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
