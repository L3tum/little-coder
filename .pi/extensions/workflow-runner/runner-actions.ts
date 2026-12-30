/** Workflow action nodes and their fail-closed filesystem path policy. */

import { chmodSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  canonicalWriteParent,
  prepareWriteParent,
  pinnedWriteOptions,
  writeAtomicText,
} from "../_shared/delegation-log-layout.ts";
import { canonicalizePath, isPathWithin } from "../_shared/atomic-write.mjs";
import { getAgentDir } from "../_shared/little-coder-settings.mjs";
import { renderTemplate } from "../_shared/workflow-def.mjs";
import { errMessage, safeString, type NodeValue } from "./runner-utils.js";
import type { Exec, NodeDef, NodeExecResult } from "./runner-types.js";

/** New workflow artifacts have a deterministic, non-private-credential mode. */
const WORKFLOW_WRITE_FILE_MODE = 0o644;

interface WorkflowFileTarget {
  /** Canonical destination, with only the parent canonicalized. */
  path: string;
  /** Original parent alias, retained so replacement races can be rejected. */
  parentAlias: string;
  boundary: string;
  /** Global agent-control file or lock sidecar aliased by this destination. */
  agentControl?: string;
}

/**
 * Return the global agent-control path (if any) aliased by `path`.
 *
 * PI's agent dir is resolved by the shared little-coder settings helper:
 * `$PI_CODING_AGENT_DIR` (including `~` expansion) or `~/.pi/agent`.
 * Canonicalize the complete path, not just its parent, so both a symlinked
 * agent-dir alias and a symlinked filename/sidecar alias are protected. The
 * lexical comparisons also cover missing/dangling control files and lock
 * directories. Exact trust.json/settings.json files are protected, as are
 * every `<control>.lock` directory and all of its descendants: proper-lockfile
 * releases a lock with rmdir, so a workflow-created child would strand the
 * sidecar and make the next acquisition fail with ELOCKED. The check is
 * scope-independent: global and bundled workflows can run in an untrusted
 * project and must not bypass pi's persistent trust/settings store.
 */
function globalAgentControlPath(path: string): string | undefined {
  let agentDir: string;
  let candidateAbsolute: string;
  let candidate: { path: string };
  try {
    agentDir = getAgentDir();
    candidateAbsolute = resolve(path);
    candidate = canonicalizePath(path);
  } catch {
    return undefined;
  }
  for (const fileName of ["trust.json", "settings.json"]) {
    const control = join(agentDir, fileName);
    try {
      const controlAbsolute = resolve(control);
      if (candidateAbsolute === controlAbsolute) return control;
      const protectedPath = canonicalizePath(controlAbsolute);
      if (
        candidate.path === protectedPath.path ||
        candidate.path === controlAbsolute
      ) {
        return control;
      }
    } catch {
      // The atomic writer remains the final fail-closed check if a path
      // cannot be canonicalized.
    }

    const lock = `${control}.lock`;
    try {
      const lockAbsolute = resolve(lock);
      if (isPathWithin(lockAbsolute, candidateAbsolute)) return lock;
      const protectedLock = canonicalizePath(lockAbsolute);
      if (
        isPathWithin(protectedLock.path, candidate.path) ||
        isPathWithin(lockAbsolute, candidate.path)
      ) {
        return lock;
      }
    } catch {
      // Keep the lexical check above as the missing-path fallback; the
      // atomic writer remains the final fail-closed check for other errors.
    }
  }
  return undefined;
}

/**
 * Resolve a `write_file` action's literal path against the run's cwd.
 *
 * The final component is deliberately NOT realpath-resolved: a final
 * symlink (including a dangling one) must reach the atomic writer, which
 * rejects it rather than following it. Only the parent is canonicalized for
 * the cwd/$HOME containment check.
 */
function resolveWorkflowFileTarget(
  cwd: string,
  rawPath: string,
): WorkflowFileTarget | undefined {
  const raw = safeString(rawPath ?? "").trim();
  if (!raw) return undefined;
  const home = homedir();
  const tildeExpanded =
    raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\");
  const expanded = tildeExpanded
    ? join(home, raw.slice(1).replace(/^[\\/]/, ""))
    : raw;
  const abs = resolve(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  const boundary = tildeExpanded ? home : cwd;
  const parentAlias = dirname(abs);
  const parent = canonicalWriteParent(parentAlias, boundary);
  const realBoundary = canonicalWriteParent(boundary);
  if (!parent || !realBoundary) return undefined;
  const target = join(parent.path, basename(abs));
  // The cwd/home itself is not a file destination.
  if (target === realBoundary.path) return undefined;
  const agentControl = globalAgentControlPath(target);
  return {
    path: target,
    parentAlias,
    boundary,
    ...(agentControl ? { agentControl } : {}),
  };
}

/** Return a safe canonical destination for callers that only need a path. */
export function resolveWorkflowFilePath(
  cwd: string,
  rawPath: string,
): string | undefined {
  const target = resolveWorkflowFileTarget(cwd, rawPath);
  if (!target || target.agentControl) return undefined;
  try {
    const st = lstatSync(target.path);
    if (st.isSymbolicLink() || st.nlink > 1) return undefined;
  } catch {
    // A missing final component is the normal create-file case. The atomic
    // writer repeats this check immediately before and after rename.
  }
  return target.path;
}

/**
 * Execute an `action` node: the graph's SIDE-EFFECT primitive. One node,
 * one effect, one of three variants — `notify` (a notify carrying the
 * rendered `message`), `write_file` (write `content` to the literal `path`),
 * `plan_phase` (enter/exit plannotator's planning phase, the SAME handshake
 * the /deep-plan pipeline drives). Always synchronous work (atomicWriteText /
 * an awaited channel emit), always fire-and-forget-safe, never prompts, and
 * it NEVER throws — a failed effect is a node failure like any other, which
 * the main loop records as `failed` with the run's normal terminal handling.
 *
 * The node's VALUE is a short string (the rendered message / the written
 * path / the op), so a downstream `{{actionId}}` reference stays useful
 * without embedding whole documents in the run ledger.
 */
export async function execAction(
  exec: Exec,
  nodeId: string,
  def: NodeDef,
  inputs: Record<string, NodeValue>,
  map: { item: string; index: number; count: number } | undefined,
): Promise<NodeExecResult> {
  const render = (tpl: string) =>
    renderTemplate(tpl, {
      args: exec.args,
      inputs,
      // Same map-var shape execSubagent uses ({{item}}/{{index}}/{{count}}
      // only bind on a map edge).
      mapMode: map !== undefined,
      item: map?.item,
      index: map?.index,
      count: map?.count,
      pruned: exec.prunedNodes,
    });
  // An action is the one node type whose effect is invisible in the run's
  // VALUES — so it must not happen after a stop either. The main loop's
  // top-of-iteration abort check already covers the normal case; this covers
  // an abort that lands while a map fan-out of action nodes is in flight.
  if (exec.rootController.signal.aborted)
    return { ok: false, error: "aborted (workflow stopped)" };
  const kind = def.action;

  if (kind === "notify") {
    const r = render(safeString(def.message ?? ""));
    if (!r.ok) return { ok: false, error: `action node ${nodeId}: ${r.error}` };
    // The run's own notify path: ctx.ui.notify when present, else the pi
    // events channel (same channel _shared/pipeline-progress.ts pushes to —
    // the runner's Exec has no `pi`-level notify helper of its own).
    try {
      if (typeof exec.ctx.ui?.notify === "function")
        exec.ctx.ui.notify(r.text, "info");
      else exec.pi.events.emit("notify", { message: r.text, type: "info" });
    } catch {
      /* a notification is never load-bearing for the run */
    }
    return { ok: true, value: r.text };
  }

  if (kind === "write_file") {
    const content = render(safeString(def.content ?? ""));
    if (!content.ok)
      return { ok: false, error: `action node ${nodeId}: ${content.error}` };
    const target = resolveWorkflowFileTarget(
      exec.cwd,
      safeString(def.path ?? ""),
    );
    if (!target)
      return {
        ok: false,
        error: `action node ${nodeId}: write_file path must be non-empty and stay inside the working directory (got ${JSON.stringify(def.path ?? "")})`,
      };
    if (target.agentControl) {
      return {
        ok: false,
        error: `action node ${nodeId}: write_file cannot write global agent-control path ${target.agentControl} (trust.json and settings.json are protected, including their .lock sidecar directories)`,
      };
    }
    try {
      const parent = prepareWriteParent(target.parentAlias, target.boundary);
      if (!parent) throw new Error("unsafe write_file parent");
      const destination = join(parent.path, basename(target.path));
      if (globalAgentControlPath(destination)) {
        throw new Error(
          "write_file destination is a protected global agent-control file or settings lock sidecar",
        );
      }
      // Never query or mutate the process-wide umask here. New workflow
      // artifacts use an explicit public-but-not-world-writable mode; an
      // existing regular file keeps its current permissions.
      let outputMode = WORKFLOW_WRITE_FILE_MODE;
      try {
        const previous = lstatSync(destination);
        if (
          previous.isFile() &&
          !previous.isSymbolicLink() &&
          previous.nlink === 1
        ) {
          outputMode = previous.mode & 0o777;
        }
      } catch {
        // A missing destination uses the explicit WORKFLOW_WRITE_FILE_MODE
        // policy below, independently of the process umask.
      }
      const options = pinnedWriteOptions(
        parent,
        target.boundary,
        false,
        (paths) => {
          if (
            globalAgentControlPath(paths.destination) ||
            globalAgentControlPath(destination)
          ) {
            throw new Error(
              "write_file destination changed to a protected global agent-control file or settings lock sidecar",
            );
          }
          // atomic-write invokes the guard before and after rename. The temp
          // name disappears only after the latter, when the inode is safe to
          // chmod through the anchored destination path.
          let tempExists = true;
          try {
            lstatSync(paths.tmp);
          } catch {
            tempExists = false;
          }
          if (!tempExists) {
            const written = lstatSync(paths.destination);
            if (
              !written.isFile() ||
              written.isSymbolicLink() ||
              written.nlink !== 1
            ) {
              throw new Error("write_file destination changed after rename");
            }
            // Apply the explicit mode only after the atomic writer has
            // validated the destination; existing files retain their mode.
            chmodSync(paths.destination, outputMode);
          }
          return true;
        },
      );
      writeAtomicText(destination, content.text, options);
      return { ok: true, value: destination };
    } catch (err) {
      return {
        ok: false,
        error: `action node ${nodeId}: write_file ${def.path}: ${errMessage(err)}`,
      };
    }
  }

  if (kind === "plan_phase") {
    const op = def.op === "exit" ? "exit" : "enter";
    try {
      if (op === "enter") {
        await exec.planPhase.enter();
        // Record the side effect before checking the stop signal so the
        // run's finally block still releases a phase that was entered.
        exec.planPhaseHeld = true;
      } else {
        await exec.planPhase.exit();
        exec.planPhaseHeld = false;
      }
    } catch (err) {
      return {
        ok: false,
        error: `action node ${nodeId}: plan_phase ${op}: ${errMessage(err)}`,
      };
    }
    if (exec.rootController.signal.aborted)
      return { ok: false, error: "aborted (workflow stopped)" };
    return { ok: true, value: op };
  }

  return {
    ok: false,
    error: `action node ${nodeId}: unknown action ${JSON.stringify(kind)} (expected notify | write_file | plan_phase)`,
  };
}
