// Session-directory listing primitive (dedup of the ~5 per-extension
// session-dir scans: webui-sessions, session-history, usage-dashboard,
// powerline-footer-unified index + welcome).
//
// This module owns exactly the shared LISTING step: resolve the sessions
// dir under agentDir (optionally the cwd-scoped `--…--` subdir), list
// files, filter to `*.jsonl`, stat each. Everything file-content-level
// (JSONL tail reads, name extraction, sorting, caps, dedupe) stays in the
// consumers.
//
// LEAF module: node: builtins + the sibling little-coder-settings.mjs
// (default agent dir) only — importable from both jiti-loaded .ts
// extensions and plain .mjs scripts. Types in the sibling
// session-files.d.mts (TS maps `.mjs` → `.d.mts` under the repo's
// `moduleResolution: "bundler"`).

import { readdirSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";

/**
 * pi's canonical cwd → session-dir encoding (pure replica of
 * session-manager.js getDefaultSessionDirPath): resolve the cwd, strip
 * one leading `/` or `\`, map every `/` `\` `:` to `-`, wrap in `--…--`,
 * and join under `<agentDir>/sessions/`.
 * @param {string} cwd
 * @param {string} [agentDir] defaults to getAgentDir()
 * @returns {string}
 */
export function sessionDirForCwd(cwd, agentDir) {
  const resolvedCwd = resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(agentDir ?? getAgentDir(), "sessions", safePath);
}

/**
 * True when `name` looks like pi's encoded cwd dir (`--…--`, at least one
 * char between the markers).
 * @param {string} name
 * @returns {boolean}
 */
function isCwdKeyDirName(name) {
  return name.length >= 5 && name.startsWith("--") && name.endsWith("--");
}

/**
 * File-level facts every consumer needs, plus the cwd key when the
 * parent dir is pi's encoded cwd dir.
 * @param {string} path
 * @param {string} name
 * @param {import("node:fs").Stats} st
 * @returns {{path: string, name: string, size: number, mtimeMs: number, cwdKey?: string}}
 */
function fileInfo(path, name, st) {
  const parent = basename(dirname(path));
  return {
    path,
    name,
    size: st.size,
    mtimeMs: st.mtimeMs,
    cwdKey: isCwdKeyDirName(parent) ? parent : undefined,
  };
}

/**
 * Sync worker. Fail-soft: a missing/unreadable dir contributes nothing
 * (never throws); entries that vanish between readdir and stat are
 * skipped. `recursive` walks subdirectories in sorted-name DFS order
 * (deterministic); non-recursive lists one dir in raw readdir order and
 * ignores subdirectories.
 * @param {string} dir
 * @param {boolean} recursive
 * @param {AbortSignal | undefined} signal
 * @param {Array<{path: string, name: string, size: number, mtimeMs: number, cwdKey?: string}>} out
 */
function listDirSync(dir, recursive, signal, out) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  if (recursive) names = [...names].sort();
  for (const name of names) {
    if (signal?.aborted) return;
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue; // vanished/unreadable between readdir and stat
    }
    if (st.isDirectory()) {
      if (recursive) listDirSync(path, recursive, signal, out);
      continue;
    }
    if (!name.endsWith(".jsonl")) continue;
    out.push(fileInfo(path, name, st));
  }
}

/**
 * List session files under `<agentDir>/sessions/` — or the cwd-scoped
 * subdir `<agentDir>/sessions/--<encoded cwd>--/` when `opts.cwd` is
 * given. Returns the concrete file-level facts (path, name, size,
 * mtimeMs, cwdKey when the parent dir is an encoded cwd dir). Missing
 * dir → [] (never throws). Order: raw readdir order (non-recursive) or
 * sorted-name DFS (recursive); consumers do their own sorting/caps.
 * @param {string} [agentDir] defaults to getAgentDir()
 * @param {{ cwd?: string, recursive?: boolean, signal?: AbortSignal }} [opts]
 * @returns {Array<{path: string, name: string, size: number, mtimeMs: number, cwdKey?: string}>}
 */
export function listSessionFiles(agentDir, opts = {}) {
  const dir = opts.cwd
    ? sessionDirForCwd(opts.cwd, agentDir)
    : join(agentDir ?? getAgentDir(), "sessions");
  const out = [];
  listDirSync(dir, !!opts.recursive, opts.signal, out);
  return out;
}

/**
 * Async (fs/promises) worker — identical semantics to listDirSync (the
 * webui resume-picker path must not block the owner event loop).
 * @param {string} dir
 * @param {boolean} recursive
 * @param {AbortSignal | undefined} signal
 * @param {Array<{path: string, name: string, size: number, mtimeMs: number, cwdKey?: string}>} out
 */
async function listDirAsync(dir, recursive, signal, out) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  if (recursive) names = [...names].sort();
  for (const name of names) {
    if (signal?.aborted) return;
    const path = join(dir, name);
    let st;
    try {
      st = await stat(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (recursive) await listDirAsync(path, recursive, signal, out);
      continue;
    }
    if (!name.endsWith(".jsonl")) continue;
    out.push(fileInfo(path, name, st));
  }
}

/**
 * Async twin of listSessionFiles — same dir resolution, filtering,
 * fail-soft semantics and ordering. Never rejects.
 * @param {string} [agentDir] defaults to getAgentDir()
 * @param {{ cwd?: string, recursive?: boolean, signal?: AbortSignal }} [opts]
 * @returns {Promise<Array<{path: string, name: string, size: number, mtimeMs: number, cwdKey?: string}>>}
 */
export async function listSessionFilesAsync(agentDir, opts = {}) {
  const dir = opts.cwd
    ? sessionDirForCwd(opts.cwd, agentDir)
    : join(agentDir ?? getAgentDir(), "sessions");
  const out = [];
  await listDirAsync(dir, !!opts.recursive, opts.signal, out);
  return out;
}
