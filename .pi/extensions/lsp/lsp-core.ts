// Source: https://github.com/prateekmedia/pi-hooks/tree/main/lsp
// Integrated for little-coder; keep this source marker for future updates.
/**
 * LSP Core - Language Server Protocol client management
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { fileFreshnessKey } from "../_shared/freshness.mjs";
import { resolveLittleCoderSettings } from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import { canonicalizePath } from "../_shared/security-policy.mjs";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
  InitializeRequest,
  InitializedNotification,
  DidOpenTextDocumentNotification,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidSaveTextDocumentNotification,
  DocumentDiagnosticRequest,
  WorkspaceDiagnosticRequest,
  DefinitionRequest,
  ReferencesRequest,
  HoverRequest,
  SignatureHelpRequest,
  DocumentSymbolRequest,
  RenameRequest,
  CodeActionRequest,
} from "vscode-languageserver-protocol/node.js";
import {
  type Diagnostic,
  type Location,
  type LocationLink,
  type DocumentSymbol,
  type SymbolInformation,
  type Hover,
  type SignatureHelp,
  type WorkspaceEdit,
  type CodeAction,
  type Command,
  type InitializeResult,
  type ServerCapabilities,
  DiagnosticSeverity,
  SymbolTag,
  CodeActionKind,
  DocumentDiagnosticReportKind,
} from "vscode-languageserver-protocol";

// ---------------------------------------------------------------------------
// Process-level safety net for JSON-RPC write failures.
//
// A language server can die at any moment (crash, OOM, user kill, /new
// shutting a stale session down), and any promise that ends up writing to
// the now-dead stdin pipe rejects. vscode-jsonrpc 8.2.0 has a known leak
// where Connection.sendRequest produces a *floating* rejection on a failed
// write (a `throw` inside an async Promise executor — see the postinstall
// patch "vscode-jsonrpc: sendRequest write failure must not leak an
// unhandled rejection" in scripts/patch-node-modules.mjs). pi registers no
// unhandledRejection handler, and Node >= 15 escalates unhandled
// rejections to uncaughtException — so a single dead pipe hard-crashed the
// whole pi process with a vscode-jsonrpc stack (the "jsonrpc" crash).
//
// This guard (installed once per process, from this module's load) swallows
// only the benign dead-pipe/write-failure class so a dead language server
// degrades gracefully; anything else rethrows and keeps pi's existing
// crash-on-real-bug behavior (uncaughtException → clean terminal restore).
// It is defense in depth: it also covers any other (future) leak path in
// the JSON-RPC stack if the node_modules patch is ever skipped on an
// upstream text change. Accepted residual (reviewed): matching on the
// message/stack text class means a NON-LSP stream rejection whose message
// happens to match (e.g. another "write after end") is also swallowed. A
// vscode-jsonrpc stack-frame check would be tighter, but would drop the
// future-leak coverage this guard exists for, so the broader class is kept.
// ---------------------------------------------------------------------------
const JSONRPC_DEAD_PIPE_RE =
  /EPIPE|ECONNRESET|ERR_STREAM_|write after end|Stream has been destroyed|Stream closed|Connection is (closed|disposed)|Pending response rejected|MessageWriteError/i;

const g = globalThis as unknown as { __lcLspRejectionGuard?: boolean };
if (!g.__lcLspRejectionGuard) {
  g.__lcLspRejectionGuard = true;
  process.on("unhandledRejection", (reason: unknown) => {
    const msg =
      reason instanceof Error
        ? `${reason.message}\n${reason.stack ?? ""}`
        : String(reason);
    if (JSONRPC_DEAD_PIPE_RE.test(msg)) {
      // Benign: a language-server pipe died under a pending write. Log it
      // (stderr) and let the session continue.
      try {
        console.error(
          `[lsp] suppressed unhandled rejection from dead LSP pipe: ${
            reason instanceof Error ? reason.message : String(reason)
          }`,
        );
      } catch {
        // stderr itself is dead — nothing left to do.
      }
      return;
    }
    // Not a known-benign dead-pipe error: restore default crash behavior so
    // real bugs still surface (pi's uncaughtException handler restores the
    // terminal and exits cleanly).
    throw reason instanceof Error ? reason : new Error(String(reason));
  });
}

// Config
const INIT_TIMEOUT_MS = 30000;
// Query requests must not be able to stall a tool call forever when a
// language server is busy or has died without closing its pipes.
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_OPEN_FILES = 30;
/** Workspace diagnostics use a small worker pool, not one unbounded Promise
 * per file. Keep this below the open-file LRU cap so a batch cannot flood a
 * language server with simultaneous document synchronization. */
export const DIAGNOSTICS_CONCURRENCY_LIMIT = 4;
const IDLE_TIMEOUT_MS = 60_000;
const CLEANUP_INTERVAL_MS = 30_000;

export const LANGUAGE_IDS: Record<string, string> = {
  ".dart": "dart",
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".vue": "vue",
  ".svelte": "svelte",
  ".astro": "astro",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".cs": "csharp",
};

// Types
interface LSPServerConfig {
  id: string;
  extensions: string[];
  findRoot: (file: string, cwd: string) => string | undefined;
  spawn: (
    root: string,
    authorized?: boolean,
  ) => Promise<
    | {
        process: ChildProcessWithoutNullStreams;
        initOptions?: Record<string, unknown>;
        /** True when the executable itself came from the project tree. */
        projectControlled?: boolean;
      }
    | undefined
  >;
}

interface OpenFile {
  version: number;
  lastAccess: number;
}

interface SymbolCacheEntry {
  value?: DocumentSymbol[];
  pending?: Promise<DocumentSymbol[]>;
}

/**
 * Per-(client, file) sync cache entry: what the server last received and the
 * on-disk freshness key that was valid when it was sent. Used to skip the
 * full file re-read + full-content didChange on unchanged query ops.
 */
interface SyncedFile {
  freshnessKey: string | null;
  contentHash: string;
}

/**
 * Loose structural views of pull-diagnostics report shapes; servers may
 * deviate from the spec, so consumers only check the fields they use.
 */
type DiagnosticReportLike = { kind?: unknown; items?: unknown };
type WorkspaceDiagnosticReportItemLike = DiagnosticReportLike & {
  uri?: unknown;
};

interface LSPClient {
  connection: MessageConnection;
  process: ChildProcessWithoutNullStreams;
  diagnostics: Map<string, Diagnostic[]>;
  openFiles: Map<string, OpenFile>;
  synced: Map<string, SyncedFile>;
  listeners: Map<string, Array<() => void>>;
  stderr: string[];
  capabilities?: ServerCapabilities;
  root: string;
  closed: boolean;
  /** Set for clients backed by a project-local executable. */
  projectControlled?: boolean;
  /** Real clients require a currently authorized root before reuse. */
  requiresProjectTrust?: boolean;
}

export interface FileDiagnosticItem {
  file: string;
  diagnostics: Diagnostic[];
  status: "ok" | "timeout" | "error" | "unsupported";
  error?: string;
}

export interface FileDiagnosticsResult {
  items: FileDiagnosticItem[];
}

// Utilities
const SEARCH_PATHS = [
  ...(process.env.PATH?.split(path.delimiter) || []),
  "/usr/local/bin",
  "/opt/homebrew/bin",
  `${process.env.HOME}/.pub-cache/bin`,
  `${process.env.HOME}/fvm/default/bin`,
  `${process.env.HOME}/go/bin`,
  `${process.env.HOME}/.cargo/bin`,
];

function which(cmd: string): string | undefined {
  const ext = process.platform === "win32" ? ".exe" : "";
  for (const dir of SEARCH_PATHS) {
    const full = path.join(dir, cmd + ext);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {}
  }
}

function normalizeFsPath(p: string): string {
  try {
    // realpathSync.native is faster on some platforms, but not always present
    const fn: (p: string) => string = fs.realpathSync.native || fs.realpathSync;
    return fn(p);
  } catch {
    return p;
  }
}

/**
 * Canonicalize a path without losing symlink/.. ordering. The shared policy
 * resolver also handles paths whose final component does not exist yet.
 * Returning undefined on a loop or an unreadable component is deliberate:
 * callers must fail closed rather than falling back to a lexical allow.
 */
export function canonicalLspPath(
  cwd: string,
  candidate: string,
): string | undefined {
  try {
    // Keep a relative cwd's raw components too; path.resolve() would erase
    // link/.. before realpath has a chance to resolve the link.
    const base = path.isAbsolute(cwd)
      ? cwd
      : `${process.cwd()}${path.sep}${cwd}`;
    return canonicalizePath(base, candidate);
  } catch {
    return undefined;
  }
}

function canonicalLspRoot(cwd: string): string | undefined {
  // Unlike a candidate below cwd, cwd itself is resolved from the process
  // cwd. Passing cwd as both arguments would incorrectly append it twice
  // when cwd is relative.
  return canonicalLspPath(process.cwd(), cwd);
}

function canonicalPathWithin(root: string, candidate: string): boolean {
  try {
    const rel = path.relative(root, candidate);
    return (
      rel === "" ||
      (rel !== ".." &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel))
    );
  } catch {
    return false;
  }
}

/** True only when candidate resolves to root itself or one of its descendants. */
export function isLspPathWithin(root: string, candidate: string): boolean {
  const canonicalRoot = canonicalLspRoot(root);
  const canonicalCandidate = canonicalLspPath(root, candidate);
  return (
    canonicalRoot !== undefined &&
    canonicalCandidate !== undefined &&
    canonicalPathWithin(canonicalRoot, canonicalCandidate)
  );
}

/** Fail-closed project trust using the same trust store as permission-gate. */
export function isLspProjectTrusted(cwd: string): boolean {
  try {
    const workspace = canonicalLspRoot(cwd);
    if (!workspace) return false;
    const settings = resolveLittleCoderSettings(workspace);
    return isProjectTrustedFailClosed(workspace, settings.defaultProjectTrust);
  } catch {
    return false;
  }
}

function existingMarkerWithin(dir: string, name: string): boolean {
  const candidate = path.join(dir, name);
  return fs.existsSync(candidate) && isLspPathWithin(dir, candidate);
}

function findNearestFile(
  startDir: string,
  targets: string[],
  stopDir: string,
): string | undefined {
  const start = canonicalLspPath(stopDir, startDir);
  const stop = canonicalLspRoot(stopDir);
  if (!start || !stop || !canonicalPathWithin(stop, start)) return undefined;

  let current = start;
  for (;;) {
    for (const t of targets) {
      if (existingMarkerWithin(current, t)) return path.join(current, t);
    }
    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function findRoot(
  file: string,
  cwd: string,
  markers: string[],
): string | undefined {
  // Check the file itself as well as its parent: a final-component symlink
  // can point outside even when path.dirname(file) is inside the workspace.
  if (!isLspPathWithin(cwd, file)) return undefined;
  const found = findNearestFile(path.dirname(file), markers, cwd);
  return found ? path.dirname(found) : undefined;
}

function findRootByExtension(
  file: string,
  cwd: string,
  extensions: string[],
): string | undefined {
  if (!isLspPathWithin(cwd, file)) return undefined;
  const start = canonicalLspPath(cwd, path.dirname(file));
  const stop = canonicalLspRoot(cwd);
  if (!start || !stop || !canonicalPathWithin(stop, start)) return undefined;

  let current = start;
  for (;;) {
    try {
      if (
        fs
          .readdirSync(current)
          .some(
            (name) =>
              extensions.some((ext) => name.endsWith(ext)) &&
              existingMarkerWithin(current, name),
          )
      )
        return current;
    } catch {}
    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function findRootCsharp(file: string, cwd: string): string | undefined {
  return (
    findRoot(file, cwd, ["global.json"]) ??
    findRootByExtension(file, cwd, [".sln", ".csproj"])
  );
}

function timeout<T>(promise: Promise<T>, ms: number, name: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} timed out`)), ms);
    promise.then(
      (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function diagnosticsDeadline(timeoutMs: number): number {
  const bounded = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0;
  return Date.now() + bounded;
}

function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function withDeadline<T>(
  operation: Promise<T>,
  deadline: number,
  name: string,
): Promise<T> {
  return timeout(operation, remainingMs(deadline), name);
}

/**
 * Canonicalize path-bearing executables before spawn. A relative PATH entry
 * (or a symlink into the project) is project-controlled too; bare command
 * names still use the normal PATH lookup and are not mistaken for local files.
 */
function prepareSpawnCommand(
  cmd: string,
  root: string,
  authorized: boolean,
): { cmd: string; projectControlled: boolean } | undefined {
  if (!path.isAbsolute(cmd) && !cmd.includes("/") && !cmd.includes("\\")) {
    return { cmd, projectControlled: false };
  }
  const canonical = canonicalLspPath(root, cmd);
  if (!canonical) return undefined;
  const projectControlled = isLspPathWithin(root, canonical);
  if (projectControlled && !authorized && !isLspProjectTrusted(root))
    return undefined;
  return { cmd: canonical, projectControlled };
}

function simpleSpawn(bin: string, args: string[] = ["--stdio"]) {
  return async (root: string, authorized = false) => {
    const cmd = which(bin);
    if (!cmd) return undefined;
    const prepared = prepareSpawnCommand(cmd, root, authorized);
    if (!prepared) return undefined;
    return {
      process: spawn(prepared.cmd, args, {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe"],
      }),
      projectControlled: prepared.projectControlled,
    };
  };
}

async function spawnChecked(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<ChildProcessWithoutNullStreams | undefined> {
  try {
    const child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });

    // If the process exits immediately (e.g. unsupported flag), treat it as a failure
    return await new Promise((resolve) => {
      let settled = false;

      const cleanup = () => {
        child.removeListener("exit", onExit);
        child.removeListener("error", onError);
      };

      let timer: NodeJS.Timeout | null = null;

      const finish = (value: ChildProcessWithoutNullStreams | undefined) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        cleanup();
        resolve(value);
      };

      const onExit = () => finish(undefined);
      const onError = () => finish(undefined);

      child.once("exit", onExit);
      child.once("error", onError);

      timer = setTimeout(() => finish(child), 200);
      timer.unref?.();
    });
  } catch {
    return undefined;
  }
}

async function spawnWithFallback(
  cmd: string,
  argsVariants: string[][],
  cwd: string,
  authorized = false,
): Promise<ChildProcessWithoutNullStreams | undefined> {
  const prepared = prepareSpawnCommand(cmd, cwd, authorized);
  if (!prepared) return undefined;
  for (const args of argsVariants) {
    const child = await spawnChecked(prepared.cmd, args, cwd);
    if (child) return child;
  }
  return undefined;
}

function findRootKotlin(file: string, cwd: string): string | undefined {
  if (!isLspPathWithin(cwd, file)) return undefined;
  // Prefer Gradle settings root for multi-module projects
  const gradleRoot = findRoot(file, cwd, [
    "settings.gradle.kts",
    "settings.gradle",
  ]);
  if (gradleRoot) return gradleRoot;

  // Fallbacks for single-module Gradle or Maven builds
  return findRoot(file, cwd, [
    "build.gradle.kts",
    "build.gradle",
    "gradlew",
    "gradlew.bat",
    "gradle.properties",
    "pom.xml",
  ]);
}

function dirContainsNestedProjectFile(
  dir: string,
  dirSuffix: string,
  markerFile: string,
): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!e.name.endsWith(dirSuffix)) continue;
      if (existingMarkerWithin(path.join(dir, e.name), markerFile)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function findRootSwift(file: string, cwd: string): string | undefined {
  if (!isLspPathWithin(cwd, file)) return undefined;
  const start = canonicalLspPath(cwd, path.dirname(file));
  const stop = canonicalLspRoot(cwd);
  if (!start || !stop || !canonicalPathWithin(stop, start)) return undefined;

  let current = start;
  for (;;) {
    if (existingMarkerWithin(current, "Package.swift")) return current;

    // Xcode projects/workspaces store their marker files *inside* a directory
    if (dirContainsNestedProjectFile(current, ".xcodeproj", "project.pbxproj"))
      return current;
    if (
      dirContainsNestedProjectFile(
        current,
        ".xcworkspace",
        "contents.xcworkspacedata",
      )
    )
      return current;

    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return undefined;
}

async function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<boolean> {
  return await new Promise((resolve) => {
    try {
      const p = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      p.on("error", () => resolve(false));
      p.on("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

async function ensureJetBrainsKotlinLspInstalled(): Promise<
  string | undefined
> {
  // Opt-in download (to avoid surprising network activity)
  const allowDownload =
    process.env.PI_LSP_AUTO_DOWNLOAD_KOTLIN_LSP === "1" ||
    process.env.PI_LSP_AUTO_DOWNLOAD_KOTLIN_LSP === "true";
  const installDir = path.join(
    os.homedir(),
    ".pi",
    "agent",
    "lsp",
    "kotlin-ls",
  );
  const launcher =
    process.platform === "win32"
      ? path.join(installDir, "kotlin-lsp.cmd")
      : path.join(installDir, "kotlin-lsp.sh");

  if (fs.existsSync(launcher)) return launcher;
  if (!allowDownload) return undefined;

  const curl = which("curl");
  const unzip = which("unzip");
  if (!curl || !unzip) return undefined;

  try {
    // Determine latest version
    const res = await fetch(
      "https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest",
      {
        headers: { "User-Agent": "pi-lsp" },
      },
    );
    if (!res.ok) return undefined;
    const release = (await res.json()) as { name?: string; tag_name?: string };
    const versionRaw = (release?.name || release?.tag_name || "").toString();
    const version = versionRaw.replace(/^v/, "");
    if (!version) return undefined;

    // Map platform/arch to JetBrains naming
    const platform = process.platform;
    const arch = process.arch;

    let kotlinArch: string = arch;
    if (arch === "arm64") kotlinArch = "aarch64";
    else if (arch === "x64") kotlinArch = "x64";

    let kotlinPlatform: string = platform;
    if (platform === "darwin") kotlinPlatform = "mac";
    else if (platform === "linux") kotlinPlatform = "linux";
    else if (platform === "win32") kotlinPlatform = "win";

    const supportedCombos = new Set([
      "mac-x64",
      "mac-aarch64",
      "linux-x64",
      "linux-aarch64",
      "win-x64",
      "win-aarch64",
    ]);
    const combo = `${kotlinPlatform}-${kotlinArch}`;
    if (!supportedCombos.has(combo)) return undefined;

    const assetName = `kotlin-lsp-${version}-${kotlinPlatform}-${kotlinArch}.zip`;
    const url = `https://download-cdn.jetbrains.com/kotlin-lsp/${version}/${assetName}`;

    fs.mkdirSync(installDir, { recursive: true });
    const zipPath = path.join(installDir, "kotlin-lsp.zip");

    const okDownload = await runCommand(
      curl,
      ["-L", "-o", zipPath, url],
      installDir,
    );
    if (!okDownload || !fs.existsSync(zipPath)) return undefined;

    const okUnzip = await runCommand(
      unzip,
      ["-o", zipPath, "-d", installDir],
      installDir,
    );
    try {
      fs.rmSync(zipPath, { force: true });
    } catch {}
    if (!okUnzip) return undefined;

    if (process.platform !== "win32") {
      try {
        fs.chmodSync(launcher, 0o755);
      } catch {}
    }

    return fs.existsSync(launcher) ? launcher : undefined;
  } catch {
    return undefined;
  }
}

async function spawnKotlinLanguageServer(
  root: string,
  authorized = false,
): Promise<ChildProcessWithoutNullStreams | undefined> {
  // Prefer JetBrains Kotlin LSP (Kotlin/kotlin-lsp) – better diagnostics for Gradle/Android projects.
  const explicit = process.env.PI_LSP_KOTLIN_LSP_PATH;
  if (explicit && fs.existsSync(explicit)) {
    return spawnWithFallback(explicit, [["--stdio"]], root, authorized);
  }

  const jetbrains =
    which("kotlin-lsp") ||
    which("kotlin-lsp.sh") ||
    which("kotlin-lsp.cmd") ||
    (await ensureJetBrainsKotlinLspInstalled());
  if (jetbrains) {
    return spawnWithFallback(jetbrains, [["--stdio"]], root, authorized);
  }

  // Fallback: org.javacs/kotlin-language-server (often lacks diagnostics without full classpath)
  const kls = which("kotlin-language-server");
  if (!kls) return undefined;
  return spawnWithFallback(kls, [[]], root, authorized);
}

async function spawnSourcekitLsp(
  root: string,
  authorized = false,
): Promise<ChildProcessWithoutNullStreams | undefined> {
  const direct = which("sourcekit-lsp");
  if (direct)
    return spawnWithFallback(direct, [[], ["--stdio"]], root, authorized);

  // macOS/Xcode: sourcekit-lsp is often available via xcrun
  const xcrun = which("xcrun");
  if (!xcrun) return undefined;
  return spawnWithFallback(
    xcrun,
    [["sourcekit-lsp"], ["sourcekit-lsp", "--stdio"]],
    root,
    authorized,
  );
}

// Server Configs
export const LSP_SERVERS: LSPServerConfig[] = [
  {
    id: "dart",
    extensions: [".dart"],
    findRoot: (f, cwd) =>
      findRoot(f, cwd, ["pubspec.yaml", "analysis_options.yaml"]),
    spawn: async (root, authorized = false) => {
      let dart = which("dart");
      const pubspec = path.join(root, "pubspec.yaml");
      if (fs.existsSync(pubspec) && isLspPathWithin(root, pubspec)) {
        try {
          const content = fs.readFileSync(pubspec, "utf-8");
          if (
            content.includes("flutter:") ||
            content.includes("sdk: flutter")
          ) {
            const flutter = which("flutter");
            if (flutter) {
              const dir = path.dirname(fs.realpathSync(flutter));
              for (const p of [
                "cache/dart-sdk/bin/dart",
                "../cache/dart-sdk/bin/dart",
              ]) {
                const c = path.join(dir, p);
                if (fs.existsSync(c)) {
                  dart = c;
                  break;
                }
              }
            }
          }
        } catch {}
      }
      if (!dart) return undefined;
      const prepared = prepareSpawnCommand(dart, root, authorized);
      if (!prepared) return undefined;
      return {
        process: spawn(prepared.cmd, ["language-server", "--protocol=lsp"], {
          cwd: root,
          stdio: ["pipe", "pipe", "pipe"],
        }),
        projectControlled: prepared.projectControlled,
      };
    },
  },
  {
    id: "typescript",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
    findRoot: (f, cwd) => {
      if (!isLspPathWithin(cwd, f)) return undefined;
      if (findNearestFile(path.dirname(f), ["deno.json", "deno.jsonc"], cwd))
        return undefined;
      return findRoot(f, cwd, [
        "package.json",
        "tsconfig.json",
        "jsconfig.json",
      ]);
    },
    spawn: async (root, authorized = false) => {
      const local = path.join(
        root,
        "node_modules/.bin/typescript-language-server",
      );
      const hasLocal = fs.existsSync(local);
      let cmd: string | undefined;
      if (hasLocal) {
        // A .bin shim is commonly a symlink into node_modules. It is still
        // project-controlled only while its canonical target stays in root;
        // never execute an escaped shim merely because its lexical path is
        // below the project.
        if (!isLspPathWithin(root, local)) return undefined;
        cmd = local;
      } else {
        cmd = which("typescript-language-server");
      }
      if (!cmd) return undefined;
      // This also covers a relative PATH entry or a global symlink that
      // resolves back into the project. The manager supplies `authorized`
      // after explicit LSP approval; direct callers still need project trust.
      const prepared = prepareSpawnCommand(cmd, root, authorized);
      if (!prepared) return undefined;
      return {
        process: spawn(prepared.cmd, ["--stdio"], {
          cwd: root,
          stdio: ["pipe", "pipe", "pipe"],
        }),
        projectControlled: prepared.projectControlled,
      };
    },
  },
  {
    id: "vue",
    extensions: [".vue"],
    findRoot: (f, cwd) =>
      findRoot(f, cwd, ["package.json", "vite.config.ts", "vite.config.js"]),
    spawn: simpleSpawn("vue-language-server"),
  },
  {
    id: "svelte",
    extensions: [".svelte"],
    findRoot: (f, cwd) =>
      findRoot(f, cwd, ["package.json", "svelte.config.js"]),
    spawn: simpleSpawn("svelteserver"),
  },
  {
    id: "pyright",
    extensions: [".py", ".pyi"],
    findRoot: (f, cwd) =>
      findRoot(f, cwd, [
        "pyproject.toml",
        "setup.py",
        "requirements.txt",
        "pyrightconfig.json",
      ]),
    spawn: simpleSpawn("pyright-langserver"),
  },
  {
    id: "gopls",
    extensions: [".go"],
    findRoot: (f, cwd) =>
      findRoot(f, cwd, ["go.work"]) || findRoot(f, cwd, ["go.mod"]),
    spawn: simpleSpawn("gopls", []),
  },
  {
    id: "kotlin",
    extensions: [".kt", ".kts"],
    findRoot: (f, cwd) => findRootKotlin(f, cwd),
    spawn: async (root, authorized = false) => {
      const proc = await spawnKotlinLanguageServer(root, authorized);
      if (!proc) return undefined;
      return { process: proc };
    },
  },
  {
    id: "swift",
    extensions: [".swift"],
    findRoot: (f, cwd) => findRootSwift(f, cwd),
    spawn: async (root, authorized = false) => {
      const proc = await spawnSourcekitLsp(root, authorized);
      if (!proc) return undefined;
      return { process: proc };
    },
  },
  {
    id: "rust-analyzer",
    extensions: [".rs"],
    findRoot: (f, cwd) => findRoot(f, cwd, ["Cargo.toml"]),
    spawn: simpleSpawn("rust-analyzer", []),
  },
  {
    id: "csharp-lsp",
    extensions: [".cs"],
    findRoot: (f, cwd) => findRootCsharp(f, cwd),
    spawn: async (root, authorized = false) => {
      const cmd = which("csharp-ls") ?? which("csharp-lsp");
      if (!cmd) return undefined;
      const prepared = prepareSpawnCommand(cmd, root, authorized);
      if (!prepared) return undefined;
      return {
        process: spawn(prepared.cmd, ["--stdio"], {
          cwd: root,
          stdio: ["pipe", "pipe", "pipe"],
        }),
        projectControlled: prepared.projectControlled,
      };
    },
  },
  {
    id: "roslyn",
    extensions: [".cs"],
    findRoot: (f, cwd) => findRootCsharp(f, cwd),
    spawn: async (root, authorized = false) => {
      const cmd =
        which("Microsoft.CodeAnalysis.LanguageServer") ??
        which("Microsoft.CodeAnalysis.LanguageServer.dll") ??
        which("roslyn-lsp");
      if (!cmd) return undefined;
      const preparedCmd = prepareSpawnCommand(cmd, root, authorized);
      if (!preparedCmd) return undefined;
      const isDll = cmd.endsWith(".dll");
      const args = isDll ? [preparedCmd.cmd, "--stdio"] : ["--stdio"];
      const bin = isDll ? (which("dotnet") ?? "dotnet") : preparedCmd.cmd;
      const preparedBin = prepareSpawnCommand(bin, root, authorized);
      if (!preparedBin) return undefined;
      return {
        process: spawn(preparedBin.cmd, args, {
          cwd: root,
          stdio: ["pipe", "pipe", "pipe"],
        }),
        projectControlled:
          preparedCmd.projectControlled || preparedBin.projectControlled,
      };
    },
  },
];

// Singleton Manager
let sharedManager: LSPManager | null = null;
let managerCwd: string | null = null;

export function getOrCreateManager(cwd: string): LSPManager {
  const nextCwd = canonicalLspRoot(cwd) ?? cwd;
  if (!sharedManager || managerCwd !== nextCwd) {
    sharedManager?.shutdown().catch(() => {});
    sharedManager = new LSPManager(cwd);
    managerCwd = nextCwd;
  }
  return sharedManager;
}

export function getManager(): LSPManager | null {
  return sharedManager;
}

export async function shutdownManager(): Promise<void> {
  const manager = sharedManager;
  if (!manager) return;

  // Clear singleton pointers first so new requests never receive a manager
  // that's currently being shut down.
  sharedManager = null;
  managerCwd = null;

  await manager.shutdown();
}

/**
 * Drop the per-file records (open-file state + cached diagnostics) for a
 * closed path. Exported pure helper over a structural client shape so it can
 * be unit-tested without a live LSP client. `closeFile` routes every
 * openFiles-removal path (idle timeout, LRU eviction) through it, so the
 * diagnostics map can no longer outlive the openFiles entry.
 */
export function forgetClosedFile(
  client: Pick<LSPClient, "openFiles" | "diagnostics" | "synced">,
  absPath: string,
): void {
  client.openFiles.delete(absPath);
  client.diagnostics.delete(absPath);
  client.synced.delete(absPath);
}

// LSP Manager
export class LSPManager {
  private clients = new Map<string, LSPClient>();
  private spawning = new Map<string, Promise<LSPClient | undefined>>();
  private symbolCache = new WeakMap<LSPClient, Map<string, SymbolCacheEntry>>();
  private broken = new Set<string>();
  private approvedRoots = new Set<string>();
  private cwd: string;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(cwd: string) {
    // Keep the manager's base stable if a hand-written caller later changes
    // process.cwd() or retargets a workspace symlink. canonicalLspRoot also
    // preserves the kernel's link/.. ordering before resolving the base.
    this.cwd =
      canonicalLspRoot(cwd) ??
      (path.isAbsolute(cwd) ? cwd : `${process.cwd()}${path.sep}${cwd}`);

    this.cleanupTimer = setInterval(
      () => this.cleanupIdleFiles(),
      CLEANUP_INTERVAL_MS,
    );
    this.cleanupTimer.unref();
  }

  private cleanupIdleFiles() {
    const now = Date.now();
    for (const client of this.clients.values()) {
      for (const [fp, state] of client.openFiles) {
        if (now - state.lastAccess > IDLE_TIMEOUT_MS)
          this.closeFile(client, fp);
      }
    }
  }

  private closeFile(client: LSPClient, absPath: string) {
    this.clearSymbolCache(client, absPath);
    if (!client.openFiles.has(absPath)) return;
    forgetClosedFile(client, absPath);
    if (client.closed) return;
    try {
      void client.connection
        .sendNotification(DidCloseTextDocumentNotification.type, {
          textDocument: { uri: pathToFileURL(absPath).href },
        })
        .catch(() => {});
    } catch {}
  }

  private evictLRU(client: LSPClient) {
    if (client.openFiles.size <= MAX_OPEN_FILES) return;
    let oldest: { path: string; time: number } | null = null;
    for (const [fp, s] of client.openFiles) {
      if (!oldest || s.lastAccess < oldest.time)
        oldest = { path: fp, time: s.lastAccess };
    }
    if (oldest) this.closeFile(client, oldest.path);
  }

  private key(id: string, root: string) {
    return `${id}:${root}`;
  }

  /** Mark a canonical project root as explicitly approved for this session. */
  authorizeRoot(root: string): void {
    const canonical = canonicalLspPath(this.cwd, root);
    if (!canonical || !isLspPathWithin(this.cwd, canonical)) return;
    this.approvedRoots.add(canonical);
    for (const config of LSP_SERVERS) {
      this.broken.delete(this.key(config.id, canonical));
    }
  }

  /** Approve every server root that can serve this file. */
  authorizeFile(filePath: string): void {
    const absPath = this.resolve(filePath);
    if (!absPath || !isLspPathWithin(this.cwd, absPath)) return;
    const ext = path.extname(absPath);
    for (const config of LSP_SERVERS) {
      if (!config.extensions.includes(ext)) continue;
      const discoveredRoot = config.findRoot(absPath, this.cwd);
      const root = discoveredRoot
        ? canonicalLspPath(this.cwd, discoveredRoot)
        : undefined;
      if (
        root &&
        isLspPathWithin(this.cwd, root) &&
        isLspPathWithin(root, absPath)
      )
        this.authorizeRoot(root);
    }
  }

  private rootAuthorized(root: string): boolean {
    const canonical = canonicalLspPath(this.cwd, root);
    if (!canonical || !isLspPathWithin(this.cwd, canonical)) return false;
    return this.approvedRoots.has(canonical) || isLspProjectTrusted(canonical);
  }

  private clearSymbolCache(client: LSPClient, absPath: string) {
    this.symbolCache.get(client)?.delete(absPath);
  }

  private request<T>(
    client: LSPClient,
    method: string | { readonly method: string },
    params: unknown,
    name: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    // The protocol exports several request-descriptor shapes. They all share
    // `method`, while MessageConnection exposes overloaded sendRequest
    // signatures; this structural view covers both without losing the
    // explicit result type supplied by each caller.
    const sendRequest = client.connection.sendRequest as unknown as (
      method: string | { readonly method: string },
      params: unknown,
    ) => Promise<T>;
    return timeout(
      sendRequest(method, params),
      Math.max(0, Math.min(timeoutMs, REQUEST_TIMEOUT_MS)),
      name,
    );
  }

  private symbolsForClient(
    client: LSPClient,
    absPath: string,
    uri: string,
  ): Promise<DocumentSymbol[]> {
    let cache = this.symbolCache.get(client);
    if (!cache) {
      cache = new Map();
      this.symbolCache.set(client, cache);
    }

    const existing = cache.get(absPath);
    if (existing?.value !== undefined) return Promise.resolve(existing.value);
    if (existing?.pending) return existing.pending;

    const entry: SymbolCacheEntry = {};
    cache.set(absPath, entry);
    const pending = this.request<
      DocumentSymbol[] | SymbolInformation[] | null | undefined
    >(
      client,
      DocumentSymbolRequest.type,
      {
        textDocument: { uri },
      },
      "document symbols",
    )
      .then((result) => {
        const symbols = this.normalizeSymbols(result);
        // A content change or didClose may have invalidated this entry while
        // the server request was in flight. Never let that older response
        // repopulate the cache.
        if (cache.get(absPath) === entry) {
          entry.value = symbols;
          entry.pending = undefined;
        }
        return symbols;
      })
      .catch((error) => {
        if (cache.get(absPath) === entry) cache.delete(absPath);
        throw error;
      });
    entry.pending = pending;
    return pending;
  }

  private async initClient(
    config: LSPServerConfig,
    root: string,
  ): Promise<LSPClient | undefined> {
    const canonicalRoot = canonicalLspPath(this.cwd, root);
    const k = this.key(config.id, canonicalRoot ?? root);
    // Even a hand-written/custom server config must not be able to move the
    // process outside the workspace. Normal discovery performs the same
    // check before calling this method; keep it here as a defense in depth.
    if (!canonicalRoot || !isLspPathWithin(this.cwd, canonicalRoot)) {
      this.broken.add(k);
      return undefined;
    }
    root = canonicalRoot;
    try {
      const handle = await config.spawn(root, this.rootAuthorized(root));
      if (!handle) {
        this.broken.add(k);
        return undefined;
      }

      const reader = new StreamMessageReader(handle.process.stdout!);
      const writer = new StreamMessageWriter(handle.process.stdin!);
      const conn = createMessageConnection(reader, writer);

      // Prevent crashes from stream errors
      handle.process.stdin?.on("error", () => {});
      handle.process.stdout?.on("error", () => {});

      const stderr: string[] = [];
      const MAX_STDERR_LINES = 200;
      handle.process.stderr?.on("data", (chunk: Buffer) => {
        try {
          const text = chunk.toString("utf-8");
          for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            stderr.push(line);
            if (stderr.length > MAX_STDERR_LINES)
              stderr.splice(0, stderr.length - MAX_STDERR_LINES);
          }
        } catch {
          // ignore
        }
      });
      handle.process.stderr?.on("error", () => {});

      const client: LSPClient = {
        connection: conn,
        process: handle.process,
        diagnostics: new Map(),
        openFiles: new Map(),
        synced: new Map(),
        listeners: new Map(),
        stderr,
        root,
        closed: false,
        projectControlled: handle.projectControlled === true,
        requiresProjectTrust: true,
      };

      conn.onNotification(
        "textDocument/publishDiagnostics",
        (params: { uri: string; diagnostics: Diagnostic[] }) => {
          const fpRaw = decodeURIComponent(new URL(params.uri).pathname);
          const fp = normalizeFsPath(fpRaw);

          client.diagnostics.set(fp, params.diagnostics);
          // Notify both raw and normalized paths (macOS often reports /private/var vs /var)
          const listeners1 = client.listeners.get(fp);
          const listeners2 =
            fp !== fpRaw ? client.listeners.get(fpRaw) : undefined;

          listeners1?.slice().forEach((fn) => {
            try {
              fn();
            } catch {
              /* listener error */
            }
          });
          listeners2?.slice().forEach((fn) => {
            try {
              fn();
            } catch {
              /* listener error */
            }
          });
        },
      );

      // Handle errors to prevent crashes
      conn.onError(() => {});
      conn.onClose(() => {
        client.closed = true;
        this.clients.delete(k);
      });

      conn.onRequest("workspace/configuration", () => [
        handle.initOptions ?? {},
      ]);
      conn.onRequest("window/workDoneProgress/create", () => null);
      conn.onRequest("client/registerCapability", () => {});
      conn.onRequest("client/unregisterCapability", () => {});
      conn.onRequest("workspace/workspaceFolders", () => [
        { name: "workspace", uri: pathToFileURL(root).href },
      ]);

      handle.process.on("exit", () => {
        client.closed = true;
        this.clients.delete(k);
      });
      handle.process.on("error", () => {
        client.closed = true;
        this.clients.delete(k);
        this.broken.add(k);
      });

      conn.listen();

      const initResult = await timeout(
        conn.sendRequest<InitializeResult>(InitializeRequest.method, {
          rootUri: pathToFileURL(root).href,
          rootPath: root,
          processId: process.pid,
          workspaceFolders: [
            { name: "workspace", uri: pathToFileURL(root).href },
          ],
          initializationOptions: handle.initOptions ?? {},
          capabilities: {
            window: { workDoneProgress: true },
            workspace: { configuration: true },
            textDocument: {
              synchronization: {
                didSave: true,
                didOpen: true,
                didChange: true,
                didClose: true,
              },
              publishDiagnostics: { versionSupport: true },
              diagnostic: {
                dynamicRegistration: false,
                relatedDocumentSupport: false,
              },
            },
          },
        }),
        INIT_TIMEOUT_MS,
        `${config.id} init`,
      );

      client.capabilities = initResult?.capabilities;

      // Fire-and-forget, but the returned promise MUST still be handled:
      // if the server process dies right after answering `initialize` (a
      // sporadic startup race — server crash, OOM, bad project config), the
      // write fails with EPIPE / ERR_STREAM_DESTROYED and an unhandled
      // rejection crashes the pi process (pi registers no
      // unhandledRejection handler, and Node >= 15 escalates rejections to
      // uncaughtException). If the server really is dead, the `exit` handler
      // below drops the client.
      void conn
        .sendNotification(InitializedNotification.type, {})
        .catch(() => {});
      if (handle.initOptions) {
        void conn
          .sendNotification("workspace/didChangeConfiguration", {
            settings: handle.initOptions,
          })
          .catch(() => {});
      }
      return client;
    } catch {
      this.broken.add(k);
      return undefined;
    }
  }

  async getClientsForFile(filePath: string): Promise<LSPClient[]> {
    const absPath = this.resolve(filePath);
    // Never discover a root, spawn a server, or send source text for a file
    // whose canonical target escapes the workspace. This check is repeated
    // for every discovered root below so custom configs cannot bypass it.
    if (!absPath || !isLspPathWithin(this.cwd, absPath)) return [];
    const ext = path.extname(absPath);
    const clients: LSPClient[] = [];

    for (const config of LSP_SERVERS) {
      if (!config.extensions.includes(ext)) continue;
      const discoveredRoot = config.findRoot(absPath, this.cwd);
      const root = discoveredRoot
        ? canonicalLspPath(this.cwd, discoveredRoot)
        : undefined;
      if (
        !root ||
        !isLspPathWithin(this.cwd, root) ||
        !isLspPathWithin(root, absPath)
      )
        continue;
      const k = this.key(config.id, root);
      if (this.broken.has(k)) continue;

      const existing = this.clients.get(k);
      if (existing) {
        // Test/fake clients predate the authorization markers and remain
        // usable. Real clients are withheld after trust is revoked unless
        // this root has an explicit session approval.
        if (
          (existing.projectControlled || existing.requiresProjectTrust) &&
          !this.rootAuthorized(root)
        )
          continue;
        clients.push(existing);
        continue;
      }

      // A project root is an execution boundary. Global binaries still need
      // an authorized LSP call (the extension prompts before this method is
      // used for tool execution); automatic warmup is limited to trusted
      // roots. Explicit per-file approval is recorded by authorizeFile().
      if (!this.rootAuthorized(root)) continue;

      if (!this.spawning.has(k)) {
        const p = this.initClient(config, root);
        this.spawning.set(k, p);
        p.finally(() => this.spawning.delete(k)).catch(() => {});
      }
      const client = await this.spawning.get(k);
      if (client) {
        // Trust may have changed while initialization was in flight. Do not
        // return a newly initialized project-controlled client after revoke.
        if (
          (client.projectControlled || client.requiresProjectTrust) &&
          !this.rootAuthorized(root)
        ) {
          // initClient returned a process that was not stored in the client
          // map yet. Dispose it immediately so a trust revocation during
          // initialization cannot leak a live language server.
          client.closed = true;
          try {
            void client.connection.sendNotification("exit").catch(() => {});
          } catch {}
          try {
            client.connection.end();
          } catch {}
          try {
            client.process.kill();
          } catch {}
          continue;
        }
        this.clients.set(k, client);
        clients.push(client);
      }
    }
    return clients;
  }

  private resolve(fp: string) {
    // Hand-written JavaScript callers can bypass the TypeScript schema. Keep
    // invalid values on a path that cannot authorize a workspace file.
    if (typeof fp !== "string") return "\0";
    const canonical = canonicalLspPath(this.cwd, fp);
    if (canonical) return canonical;
    // Do not fall back to a lexically collapsed path: link/.. can resolve
    // differently in the kernel. An invalid sentinel fails every boundary
    // check instead of accidentally authorizing another file.
    return "\0";
  }
  private langId(fp: string) {
    return LANGUAGE_IDS[path.extname(fp)] || "plaintext";
  }
  private readFile(fp: string): string | null {
    try {
      // Re-check at the read boundary as well as during discovery. If a
      // parent or final component became a symlink after the first check,
      // never read the escaped target.
      const canonical = canonicalLspPath(this.cwd, fp);
      if (!canonical || !isLspPathWithin(this.cwd, canonical)) return null;
      return fs.readFileSync(canonical, "utf-8");
    } catch {
      return null;
    }
  }

  /** sha256 of file content; equality with the last-synced hash means an
   * mtime/size-only touch that did not change what the server holds. */
  private static hashContent(content: string): string {
    return createHash("sha256").update(content).digest("hex");
  }

  private explainNoLsp(absPath: string): string {
    const ext = path.extname(absPath);

    if (ext === ".kt" || ext === ".kts") {
      const root = findRootKotlin(absPath, this.cwd);
      if (!root)
        return `No Kotlin project root detected (looked for settings.gradle(.kts), build.gradle(.kts), gradlew, pom.xml under cwd)`;

      const hasJetbrains = !!(
        which("kotlin-lsp") ||
        which("kotlin-lsp.sh") ||
        which("kotlin-lsp.cmd") ||
        process.env.PI_LSP_KOTLIN_LSP_PATH
      );
      const hasKls = !!which("kotlin-language-server");

      if (!hasJetbrains && !hasKls) {
        return "No Kotlin LSP binary found. Install Kotlin/kotlin-lsp (recommended) or org.javacs/kotlin-language-server.";
      }

      const k = this.key("kotlin", root);
      if (this.broken.has(k))
        return `Kotlin LSP failed to initialize for root: ${root}`;

      if (!hasJetbrains && hasKls) {
        return "Kotlin LSP is running via kotlin-language-server, but that server often does not produce diagnostics for Gradle/Android projects. Prefer Kotlin/kotlin-lsp.";
      }

      return `Kotlin LSP unavailable for root: ${root}`;
    }

    if (ext === ".swift") {
      const root = findRootSwift(absPath, this.cwd);
      if (!root)
        return `No Swift project root detected (looked for Package.swift, *.xcodeproj, *.xcworkspace under cwd)`;
      if (!which("sourcekit-lsp") && !which("xcrun"))
        return "sourcekit-lsp not found (and xcrun missing)";
      const k = this.key("swift", root);
      if (this.broken.has(k))
        return `sourcekit-lsp failed to initialize for root: ${root}`;
      return `Swift LSP unavailable for root: ${root}`;
    }

    return `No LSP for ${ext}`;
  }

  private toPos(line: number, col: number) {
    return { line: Math.max(0, line - 1), character: Math.max(0, col - 1) };
  }

  private normalizeLocs(
    result: Location | Location[] | LocationLink[] | null | undefined,
  ): Location[] {
    if (!result) return [];
    const items = Array.isArray(result) ? result : [result];
    if (!items.length) return [];
    if ("uri" in items[0] && "range" in items[0]) return items as Location[];
    return (items as LocationLink[]).map((l) => ({
      uri: l.targetUri,
      range: l.targetSelectionRange ?? l.targetRange,
    }));
  }

  private normalizeSymbols(
    result: DocumentSymbol[] | SymbolInformation[] | null | undefined,
  ): DocumentSymbol[] {
    if (!result?.length) return [];
    const first = result[0];
    if ("location" in first) {
      return (result as SymbolInformation[]).map((s) => ({
        name: s.name,
        kind: s.kind,
        range: s.location.range,
        selectionRange: s.location.range,
        detail: s.containerName,
        // SymbolInformation.deprecated is deprecated in favor of tags.
        // Preserve server-provided tags while converting the legacy flag.
        tags: s.deprecated
          ? [...new Set([...(s.tags ?? []), SymbolTag.Deprecated])]
          : s.tags,
        children: [],
      }));
    }
    return result as DocumentSymbol[];
  }

  private async openOrUpdate(
    clients: LSPClient[],
    absPath: string,
    uri: string,
    langId: string,
    content: string | null,
    evict = true,
    freshnessKey: string | null = null,
  ) {
    const now = Date.now();
    const contentHash =
      content === null ? null : LSPManager.hashContent(content);
    for (const client of clients) {
      if (client.closed) continue;
      const state = client.openFiles.get(absPath);
      const synced = client.synced.get(absPath);
      try {
        if (
          content === null ||
          (state &&
            freshnessKey !== null &&
            synced?.freshnessKey === freshnessKey)
        ) {
          // Unchanged since this client's last sync (or the caller verified
          // every client is synced): the server already holds the current
          // content. Skip didChange/didSave entirely; only bump activity so
          // idle-eviction/LRU does not close the file out from under us.
          if (state)
            client.openFiles.set(absPath, {
              version: state.version,
              lastAccess: now,
            });
          continue;
        }
        if (state) {
          if (synced && synced.contentHash === contentHash) {
            // Freshness key moved (e.g. mtime touch) but content is
            // byte-identical: refresh the cached key, send nothing.
            client.openFiles.set(absPath, {
              version: state.version,
              lastAccess: now,
            });
            client.synced.set(absPath, {
              freshnessKey,
              contentHash: synced.contentHash,
            });
            continue;
          }
          this.clearSymbolCache(client, absPath);
          const v = state.version + 1;
          client.openFiles.set(absPath, { version: v, lastAccess: now });
          void client.connection
            .sendNotification(DidChangeTextDocumentNotification.type, {
              textDocument: { uri, version: v },
              contentChanges: [{ text: content }],
            })
            .catch(() => {});
        } else {
          this.clearSymbolCache(client, absPath);
          // For some servers (e.g. kotlin-language-server), diagnostics only start flowing after a didChange.
          // We open at version 0, then immediately send a full-content didChange at version 1.
          client.openFiles.set(absPath, { version: 1, lastAccess: now });
          void client.connection
            .sendNotification(DidOpenTextDocumentNotification.type, {
              textDocument: {
                uri,
                languageId: langId,
                version: 0,
                text: content,
              },
            })
            .catch(() => {});
          void client.connection
            .sendNotification(DidChangeTextDocumentNotification.type, {
              textDocument: { uri, version: 1 },
              contentChanges: [{ text: content }],
            })
            .catch(() => {});
          if (evict) this.evictLRU(client);
        }
        if (contentHash !== null)
          client.synced.set(absPath, { freshnessKey, contentHash });
        // Send didSave to trigger analysis (important for TypeScript)
        void client.connection
          .sendNotification(DidSaveTextDocumentNotification.type, {
            textDocument: { uri },
            text: content,
          })
          .catch(() => {});
      } catch {}
    }
  }

  private async loadFile(filePath: string) {
    const absPath = this.resolve(filePath);
    if (!absPath || !isLspPathWithin(this.cwd, absPath)) return null;
    const clients = await this.getClientsForFile(absPath);
    if (!clients.length) return null;
    const freshnessKey = fileFreshnessKey(absPath);
    if (freshnessKey === null) return null;
    // Every client already synced this exact on-disk version: the servers
    // hold the current content, so no re-read and no didChange is needed.
    // `content: null` is the "fully synced" sentinel consumed by
    // openOrUpdate (activity bump only).
    if (
      clients.every((c) => c.synced.get(absPath)?.freshnessKey === freshnessKey)
    ) {
      return {
        clients,
        absPath,
        uri: pathToFileURL(absPath).href,
        langId: this.langId(absPath),
        content: null,
        freshnessKey,
      };
    }
    const content = this.readFile(absPath);
    if (content === null) return null;
    return {
      clients,
      absPath,
      uri: pathToFileURL(absPath).href,
      langId: this.langId(absPath),
      content,
      freshnessKey,
    };
  }

  private waitForDiagnostics(
    client: LSPClient,
    absPath: string,
    timeoutMs: number,
    isNew: boolean,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      if (client.closed) return resolve(false);

      let resolved = false;
      let settleTimer: NodeJS.Timeout | null = null;
      let listener: () => void = () => {};

      const cleanupListener = () => {
        const listeners = client.listeners.get(absPath);
        if (!listeners) return;
        const idx = listeners.indexOf(listener);
        if (idx !== -1) listeners.splice(idx, 1);
        if (listeners.length === 0) client.listeners.delete(absPath);
      };

      const finish = (value: boolean) => {
        if (resolved) return;
        resolved = true;
        if (settleTimer) clearTimeout(settleTimer);
        clearTimeout(timer);
        cleanupListener();
        resolve(value);
      };

      // Some servers publish diagnostics multiple times (often empty first, then real results).
      // For new documents, if diagnostics are still empty, debounce a bit.
      listener = () => {
        if (resolved) return;

        const current = client.diagnostics.get(absPath);
        if (current && current.length > 0) return finish(true);

        if (!isNew) return finish(true);

        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => finish(true), 2500);
        settleTimer.unref?.();
      };

      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();

      const listeners = client.listeners.get(absPath) || [];
      listeners.push(listener);
      client.listeners.set(absPath, listeners);
    });
  }

  private async pullDiagnostics(
    client: LSPClient,
    absPath: string,
    uri: string,
    timeoutMs: number,
  ): Promise<{ diagnostics: Diagnostic[]; responded: boolean }> {
    if (client.closed) return { diagnostics: [], responded: false };

    // Only attempt Pull Diagnostics if the server advertises support.
    // (Some servers throw and log noisy errors if we call these methods.)
    if (!client.capabilities || !client.capabilities.diagnosticProvider) {
      return { diagnostics: [], responded: false };
    }

    // Prefer new Pull Diagnostics if supported by the server
    try {
      const res = (await this.request<DiagnosticReportLike | null | undefined>(
        client,
        DocumentDiagnosticRequest.method,
        {
          textDocument: { uri },
        },
        "document diagnostics",
        timeoutMs,
      )) as DiagnosticReportLike | null | undefined;

      if (res?.kind === DocumentDiagnosticReportKind.Full) {
        return {
          diagnostics: Array.isArray(res.items) ? res.items : [],
          responded: true,
        };
      }
      if (res?.kind === DocumentDiagnosticReportKind.Unchanged) {
        return {
          diagnostics: client.diagnostics.get(absPath) || [],
          responded: true,
        };
      }
      if (Array.isArray(res?.items)) {
        return { diagnostics: res.items, responded: true };
      }
      return { diagnostics: [], responded: true };
    } catch {
      // ignore
    }

    // Fallback: some servers only support WorkspaceDiagnosticRequest
    try {
      const res = (await this.request<
        | {
            items?: WorkspaceDiagnosticReportItemLike[];
          }
        | null
        | undefined
      >(
        client,
        WorkspaceDiagnosticRequest.method,
        {
          previousResultIds: [],
        },
        "workspace diagnostics",
        timeoutMs,
      )) as { items?: WorkspaceDiagnosticReportItemLike[] } | null | undefined;

      const items: WorkspaceDiagnosticReportItemLike[] = res?.items || [];
      const match = items.find((it) => it?.uri === uri);
      if (match?.kind === DocumentDiagnosticReportKind.Full) {
        return {
          diagnostics: Array.isArray(match.items) ? match.items : [],
          responded: true,
        };
      }
      if (Array.isArray(match?.items)) {
        return { diagnostics: match.items, responded: true };
      }
      return { diagnostics: [], responded: true };
    } catch {
      return { diagnostics: [], responded: false };
    }
  }

  async touchFileAndWait(
    filePath: string,
    timeoutMs: number,
  ): Promise<{
    diagnostics: Diagnostic[];
    receivedResponse: boolean;
    unsupported?: boolean;
    error?: string;
  }> {
    const absPath = this.resolve(filePath);

    if (!absPath || !isLspPathWithin(this.cwd, absPath)) {
      return {
        diagnostics: [],
        receivedResponse: false,
        unsupported: true,
        error: "File is outside the workspace",
      };
    }

    if (!fs.existsSync(absPath)) {
      return {
        diagnostics: [],
        receivedResponse: false,
        unsupported: true,
        error: "File not found",
      };
    }

    const clients = await this.getClientsForFile(absPath);
    if (!clients.length) {
      return {
        diagnostics: [],
        receivedResponse: false,
        unsupported: true,
        error: this.explainNoLsp(absPath),
      };
    }

    const freshnessKey = fileFreshnessKey(absPath);
    // Unchanged on disk since every client last synced, and diagnostics are
    // already cached: the servers hold the current content. Return the cached
    // diagnostics without re-reading the file or re-syncing (no didChange/
    // didSave, no diagnostics wait).
    if (
      freshnessKey !== null &&
      clients.every(
        (c) =>
          c.synced.get(absPath)?.freshnessKey === freshnessKey &&
          c.diagnostics.has(absPath),
      )
    ) {
      const diags: Diagnostic[] = [];
      for (const c of clients) {
        const d = c.diagnostics.get(absPath);
        if (d) diags.push(...d);
      }
      return { diagnostics: diags, receivedResponse: true };
    }

    const content = this.readFile(absPath);
    if (content === null) {
      return {
        diagnostics: [],
        receivedResponse: false,
        unsupported: true,
        error: "Could not read file",
      };
    }

    const uri = pathToFileURL(absPath).href;
    const langId = this.langId(absPath);
    const isNew = clients.some((c) => !c.openFiles.has(absPath));

    const waits = clients.map((c) =>
      this.waitForDiagnostics(c, absPath, timeoutMs, isNew),
    );
    await this.openOrUpdate(
      clients,
      absPath,
      uri,
      langId,
      content,
      true,
      freshnessKey,
    );
    const results = await Promise.all(waits);

    let responded = results.some((r) => r);
    const diags: Diagnostic[] = [];
    for (const c of clients) {
      const d = c.diagnostics.get(absPath);
      if (d) diags.push(...d);
    }
    if (!responded && clients.some((c) => c.diagnostics.has(absPath)))
      responded = true;

    // If we didn't get pushed diagnostics (common for some servers), try pull diagnostics.
    if (!responded || diags.length === 0) {
      const pulled = await Promise.all(
        clients.map((c) => this.pullDiagnostics(c, absPath, uri, timeoutMs)),
      );
      for (let i = 0; i < clients.length; i++) {
        const r = pulled[i];
        if (r.responded) responded = true;
        if (r.diagnostics.length) {
          clients[i].diagnostics.set(absPath, r.diagnostics);
          diags.push(...r.diagnostics);
        }
      }
    }

    return { diagnostics: diags, receivedResponse: responded };
  }

  async getDiagnosticsForFiles(
    files: string[],
    timeoutMs: number,
  ): Promise<FileDiagnosticsResult> {
    const unique = [...new Set(files.map((f) => this.resolve(f)))];
    const results = new Array<FileDiagnosticItem>(unique.length);
    const deadline = diagnosticsDeadline(timeoutMs);
    let next = 0;

    // Each worker owns one file at a time. The old single-file implementation
    // remains the protocol/state-machine core; invoking it concurrently gives
    // us parallelism without changing diagnostic result ordering or cleanup
    // semantics. One request-level deadline is shared by every worker,
    // including queue wait, initialization, push waits, and pull fallback;
    // this avoids the old N × per-file-timeout workspace latency.
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= unique.length) return;
        const absPath = unique[index];
        try {
          if (!isLspPathWithin(this.cwd, absPath)) {
            results[index] = {
              file: absPath,
              diagnostics: [],
              status: "error",
              error: "File is outside the workspace",
            };
            continue;
          }
          if (remainingMs(deadline) === 0) {
            results[index] = {
              file: absPath,
              diagnostics: [],
              status: "timeout",
              error: "LSP did not respond",
            };
            continue;
          }
          const operation = this.diagnosticsForFileSequential(
            [absPath],
            remainingMs(deadline),
          );
          const one = await withDeadline(
            operation,
            deadline,
            "workspace diagnostics",
          );
          results[index] = one.items[0] ?? {
            file: absPath,
            diagnostics: [],
            status: "timeout",
            error: "LSP did not respond",
          };
        } catch (error) {
          const timedOut =
            remainingMs(deadline) === 0 ||
            (error instanceof Error && error.message.includes("timed out"));
          results[index] = {
            file: absPath,
            diagnostics: [],
            status: timedOut ? "timeout" : "error",
            error: timedOut ? "LSP did not respond" : String(error),
          };
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(DIAGNOSTICS_CONCURRENCY_LIMIT, unique.length) },
      () => worker(),
    );
    await Promise.all(workers);
    for (const c of this.clients.values()) {
      while (c.openFiles.size > MAX_OPEN_FILES) this.evictLRU(c);
    }
    return {
      items: results.filter(
        (item): item is FileDiagnosticItem => item !== undefined,
      ),
    };
  }

  private async diagnosticsForFileSequential(
    files: string[],
    timeoutMs: number,
  ): Promise<FileDiagnosticsResult> {
    const unique = [...new Set(files.map((f) => this.resolve(f)))];
    const results: FileDiagnosticItem[] = [];
    const toClose: Map<LSPClient, string[]> = new Map();

    for (const absPath of unique) {
      if (!isLspPathWithin(this.cwd, absPath)) {
        results.push({
          file: absPath,
          diagnostics: [],
          status: "error",
          error: "File is outside the workspace",
        });
        continue;
      }
      if (!fs.existsSync(absPath)) {
        results.push({
          file: absPath,
          diagnostics: [],
          status: "error",
          error: "File not found",
        });
        continue;
      }

      let clients: LSPClient[];
      try {
        clients = await this.getClientsForFile(absPath);
      } catch (e) {
        results.push({
          file: absPath,
          diagnostics: [],
          status: "error",
          error: String(e),
        });
        continue;
      }

      if (!clients.length) {
        results.push({
          file: absPath,
          diagnostics: [],
          status: "unsupported",
          error: this.explainNoLsp(absPath),
        });
        continue;
      }

      const freshnessKey = fileFreshnessKey(absPath);
      // Unchanged since every client last synced with cached diagnostics:
      // reuse them without re-reading or re-syncing this file.
      if (
        freshnessKey !== null &&
        clients.every(
          (c) =>
            c.synced.get(absPath)?.freshnessKey === freshnessKey &&
            c.diagnostics.has(absPath),
        )
      ) {
        const diags: Diagnostic[] = [];
        for (const c of clients) {
          const d = c.diagnostics.get(absPath);
          if (d) diags.push(...d);
        }
        results.push({ file: absPath, diagnostics: diags, status: "ok" });
        continue;
      }

      const content = this.readFile(absPath);
      if (content === null) {
        results.push({
          file: absPath,
          diagnostics: [],
          status: "error",
          error: "Could not read file",
        });
        continue;
      }

      const uri = pathToFileURL(absPath).href;
      const langId = this.langId(absPath);
      const isNew = clients.some((c) => !c.openFiles.has(absPath));

      for (const c of clients) {
        if (!c.openFiles.has(absPath)) {
          if (!toClose.has(c)) toClose.set(c, []);
          toClose.get(c)!.push(absPath);
        }
      }

      const waits = clients.map((c) =>
        this.waitForDiagnostics(c, absPath, timeoutMs, isNew),
      );
      await this.openOrUpdate(
        clients,
        absPath,
        uri,
        langId,
        content,
        false,
        freshnessKey,
      );
      const waitResults = await Promise.all(waits);

      const diags: Diagnostic[] = [];
      for (const c of clients) {
        const d = c.diagnostics.get(absPath);
        if (d) diags.push(...d);
      }

      let responded = waitResults.some((r) => r) || diags.length > 0;

      if (!responded || diags.length === 0) {
        const pulled = await Promise.all(
          clients.map((c) => this.pullDiagnostics(c, absPath, uri, timeoutMs)),
        );
        for (let i = 0; i < clients.length; i++) {
          const r = pulled[i];
          if (r.responded) responded = true;
          if (r.diagnostics.length) {
            clients[i].diagnostics.set(absPath, r.diagnostics);
            diags.push(...r.diagnostics);
          }
        }
      }

      if (!responded && !diags.length) {
        results.push({
          file: absPath,
          diagnostics: [],
          status: "timeout",
          error: "LSP did not respond",
        });
      } else {
        results.push({ file: absPath, diagnostics: diags, status: "ok" });
      }
    }

    // Cleanup opened files
    for (const [c, fps] of toClose) {
      for (const fp of fps) this.closeFile(c, fp);
    }
    for (const c of this.clients.values()) {
      while (c.openFiles.size > MAX_OPEN_FILES) this.evictLRU(c);
    }

    return { items: results };
  }

  async getDefinition(
    fp: string,
    line: number,
    col: number,
  ): Promise<Location[]> {
    const l = await this.loadFile(fp);
    if (!l) return [];
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );
    const pos = this.toPos(line, col);
    const results = await Promise.all(
      l.clients.map(async (c) => {
        if (c.closed) return [];
        try {
          return this.normalizeLocs(
            await this.request<Location | Location[] | LocationLink[] | null>(
              c,
              DefinitionRequest.type,
              {
                textDocument: { uri: l.uri },
                position: pos,
              },
              "definition",
            ),
          );
        } catch {
          return [];
        }
      }),
    );
    return results.flat();
  }

  async getReferences(
    fp: string,
    line: number,
    col: number,
  ): Promise<Location[]> {
    const l = await this.loadFile(fp);
    if (!l) return [];
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );
    const pos = this.toPos(line, col);
    const results = await Promise.all(
      l.clients.map(async (c) => {
        if (c.closed) return [];
        try {
          return this.normalizeLocs(
            await this.request<Location[] | null>(
              c,
              ReferencesRequest.type,
              {
                textDocument: { uri: l.uri },
                position: pos,
                context: { includeDeclaration: true },
              },
              "references",
            ),
          );
        } catch {
          return [];
        }
      }),
    );
    return results.flat();
  }

  async getHover(fp: string, line: number, col: number): Promise<Hover | null> {
    const l = await this.loadFile(fp);
    if (!l) return null;
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );
    const pos = this.toPos(line, col);
    for (const c of l.clients) {
      if (c.closed) continue;
      try {
        const r = await this.request<Hover | null>(
          c,
          HoverRequest.type,
          {
            textDocument: { uri: l.uri },
            position: pos,
          },
          "hover",
        );
        if (r) return r;
      } catch {}
    }
    return null;
  }

  async getSignatureHelp(
    fp: string,
    line: number,
    col: number,
  ): Promise<SignatureHelp | null> {
    const l = await this.loadFile(fp);
    if (!l) return null;
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );
    const pos = this.toPos(line, col);
    for (const c of l.clients) {
      if (c.closed) continue;
      try {
        const r = await this.request<SignatureHelp | null>(
          c,
          SignatureHelpRequest.type,
          {
            textDocument: { uri: l.uri },
            position: pos,
          },
          "signature help",
        );
        if (r) return r;
      } catch {}
    }
    return null;
  }

  async getDocumentSymbols(fp: string): Promise<DocumentSymbol[]> {
    const l = await this.loadFile(fp);
    if (!l) return [];
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );
    const results = await Promise.all(
      l.clients.map(async (c) => {
        if (c.closed) return [];
        try {
          return await this.symbolsForClient(c, l.absPath, l.uri);
        } catch {
          return [];
        }
      }),
    );
    return results.flat();
  }

  async rename(
    fp: string,
    line: number,
    col: number,
    newName: string,
  ): Promise<WorkspaceEdit | null> {
    const l = await this.loadFile(fp);
    if (!l) return null;
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );
    const pos = this.toPos(line, col);
    for (const c of l.clients) {
      if (c.closed) continue;
      try {
        const r = await this.request<WorkspaceEdit | null>(
          c,
          RenameRequest.type,
          {
            textDocument: { uri: l.uri },
            position: pos,
            newName,
          },
          "rename",
        );
        if (r) return r;
      } catch {}
    }
    return null;
  }

  async getCodeActions(
    fp: string,
    startLine: number,
    startCol: number,
    endLine?: number,
    endCol?: number,
  ): Promise<(CodeAction | Command)[]> {
    const l = await this.loadFile(fp);
    if (!l) return [];
    await this.openOrUpdate(
      l.clients,
      l.absPath,
      l.uri,
      l.langId,
      l.content,
      true,
      l.freshnessKey,
    );

    const start = this.toPos(startLine, startCol);
    const end = this.toPos(endLine ?? startLine, endCol ?? startCol);
    const range = { start, end };

    // Get diagnostics for this range to include in context
    const diagnostics: Diagnostic[] = [];
    for (const c of l.clients) {
      const fileDiags = c.diagnostics.get(l.absPath) || [];
      for (const d of fileDiags) {
        if (this.rangesOverlap(d.range, range)) diagnostics.push(d);
      }
    }

    const results = await Promise.all(
      l.clients.map(async (c) => {
        if (c.closed) return [];
        try {
          const r = await this.request<(CodeAction | Command)[] | null>(
            c,
            CodeActionRequest.type,
            {
              textDocument: { uri: l.uri },
              range,
              context: {
                diagnostics,
                only: [
                  CodeActionKind.QuickFix,
                  CodeActionKind.Refactor,
                  CodeActionKind.Source,
                ],
              },
            },
            "code actions",
          );
          return r || [];
        } catch {
          return [];
        }
      }),
    );
    return results.flat();
  }

  private rangesOverlap(
    a: {
      start: { line: number; character: number };
      end: { line: number; character: number };
    },
    b: {
      start: { line: number; character: number };
      end: { line: number; character: number };
    },
  ): boolean {
    if (a.end.line < b.start.line || b.end.line < a.start.line) return false;
    if (a.end.line === b.start.line && a.end.character < b.start.character)
      return false;
    if (b.end.line === a.start.line && b.end.character < a.start.character)
      return false;
    return true;
  }

  async shutdown() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    const clients = Array.from(this.clients.values());
    this.clients.clear();
    for (const c of clients) {
      const wasClosed = c.closed;
      c.closed = true;
      if (!wasClosed) {
        try {
          await Promise.race([
            c.connection.sendRequest("shutdown"),
            new Promise((r) => setTimeout(r, 1000)),
          ]);
        } catch {}
        try {
          void c.connection.sendNotification("exit").catch(() => {});
        } catch {}
      }
      try {
        c.connection.end();
      } catch {}
      try {
        c.process.kill();
      } catch {}
    }
  }
}

// Diagnostic Formatting
export { DiagnosticSeverity };
export type SeverityFilter = "all" | "error" | "warning" | "info" | "hint";

export function formatDiagnostic(d: Diagnostic): string {
  const sev = ["", "ERROR", "WARN", "INFO", "HINT"][d.severity || 1];
  return `${sev} [${d.range.start.line + 1}:${d.range.start.character + 1}] ${d.message}`;
}

export function filterDiagnosticsBySeverity(
  diags: Diagnostic[],
  filter: SeverityFilter,
): Diagnostic[] {
  if (filter === "all") return diags;
  const max = { error: 1, warning: 2, info: 3, hint: 4 }[filter];
  return diags.filter((d) => (d.severity || 1) <= max);
}

// URI utilities
export function uriToPath(uri: string): string {
  if (uri.startsWith("file://"))
    try {
      return fileURLToPath(uri);
    } catch {}
  return uri;
}

// Symbol search
export function findSymbolPosition(
  symbols: DocumentSymbol[],
  query: string,
): { line: number; character: number } | null {
  const q = query.toLowerCase();
  let exact: { line: number; character: number } | null = null;
  let partial: { line: number; character: number } | null = null;

  const visit = (items: DocumentSymbol[]) => {
    for (const sym of items) {
      const name = String(sym?.name ?? "").toLowerCase();
      const pos = sym?.selectionRange?.start ?? sym?.range?.start;
      if (
        pos &&
        typeof pos.line === "number" &&
        typeof pos.character === "number"
      ) {
        if (!exact && name === q) exact = pos;
        if (!partial && name.includes(q)) partial = pos;
      }
      if (sym?.children?.length) visit(sym.children);
    }
  };
  visit(symbols);
  return exact ?? partial;
}

export async function resolvePosition(
  manager: LSPManager,
  file: string,
  query: string,
): Promise<{ line: number; column: number } | null> {
  const symbols = await manager.getDocumentSymbols(file);
  const pos = findSymbolPosition(symbols, query);
  return pos ? { line: pos.line + 1, column: pos.character + 1 } : null;
}

/**
 * Format a list of document symbols into display lines.
 *
 * Uses `selectionRange` (the identifier's own range) rather than `range` (the
 * full declaration span) so that the reported line:column points at the symbol
 * name itself — the position that hover, definition, and references requests
 * all expect.  Falls back to `range` for servers that omit `selectionRange`.
 */
export function collectSymbols(
  symbols: DocumentSymbol[],
  depth = 0,
  lines: string[] = [],
  query?: string,
): string[] {
  for (const sym of symbols) {
    const name = sym?.name ?? "<unknown>";
    if (query && !name.toLowerCase().includes(query.toLowerCase())) {
      if (sym?.children?.length)
        collectSymbols(sym.children, depth + 1, lines, query);
      continue;
    }
    const startPos = sym?.selectionRange?.start ?? sym?.range?.start;
    const loc = startPos
      ? `${startPos.line + 1}:${startPos.character + 1}`
      : "";
    lines.push(`${"  ".repeat(depth)}${name}${loc ? ` (${loc})` : ""}`);
    if (sym?.children?.length)
      collectSymbols(sym.children, depth + 1, lines, query);
  }
  return lines;
}
