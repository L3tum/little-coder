/**
 * Sandboxed executor for `code` workflow nodes.
 *
 * A code node is a pure, host-free transformation: it receives a `ctx`
 * (the wired `inputs`, the run `args`, and — in map mode — `item`/`index`/
 * `count`) and returns a string / string[] / JSON-serializable value. It
 * runs in a `node:vm` context whose ONLY context keys are `module`,
 * `exports`, and `ctx` (plus the JS language builtins the runtime provides)
 * — host globals are not exposed as context keys. That is a CPU-timeout
 * boundary for TRUSTED user code, NOT an adversarial isolation: a determined
 * `vm` escape (e.g. to `process` via the prototype chain) is possible, so
 * code-node authors are trusted. The `vm.Script` timeout bounds CPU so a
 * pathological body cannot wedge the run.
 *
 * Two authoring forms are supported (the shared palette uses the first):
 *   1. A FUNCTION EXPRESSION: `(ctx) => …` or `function (ctx) { … }`.
 *      Evaluated as `(<body>)`, then called with `ctx`. A bare literal
 *      expression (`1`, `"hi"`) is used as the value directly.
 *   2. A MODULE SCRIPT: sets `module.exports = <function | value>`. Used when
 *      the body is a statement block rather than a single expression.
 *
 * Never throws: every failure (syntax error, runtime throw, timeout, or a
 * non-coercible output) is reported as `{ ok: false, error }`. A code node is
 * user-authored data — a bad body must fail the NODE, not crash the process.
 */

import vm from "node:vm";
import { DEFAULT_CODE_NODE_TIMEOUT_MS } from "../_shared/workflow-def.mjs";

/** Human-readable message for an unknown thrown value. */
function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The context handed to a code node body (function arg / module `ctx`). */
export interface CodeNodeCtx {
  /** Wired upstream outputs, keyed by SOURCE node id (string or string[]). */
  inputs: Record<string, string | string[]>;
  /** Resolved run arguments (name → value). */
  args: Record<string, string>;
  /** Map mode only: the current map item. */
  item?: string;
  /** Map mode only: the 0-based index of the current item. */
  index?: number;
  /** Map mode only: the total item count. */
  count?: number;
}

export interface CodeNodeResult {
  ok: boolean;
  /** Present when ok: a string or string[] (a code node's legal outputs). */
  value?: string | string[];
  /** Present when !ok: a human-readable reason. */
  error?: string;
}

/**
 * Coerce an arbitrary returned value into a legal code-node output
 * (string | string[]). Objects are JSON-stringified deterministically;
 * null/undefined → "". Returns a `{ error }` marker only for values that
 * cannot be represented (circular JSON).
 */
function coerceOutput(v: unknown): string | string[] | { error: string } {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v.map((x) =>
      typeof x === "string"
        ? x
        : x === null || x === undefined
          ? ""
          : String(x),
    );
  }
  if (v === null || v === undefined) return "";
  if (
    typeof v === "number" ||
    typeof v === "boolean" ||
    typeof v === "bigint"
  ) {
    return String(v);
  }
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return { error: "code node returned a value that cannot be serialized" };
  }
}

/**
 * The shared tail of both sandbox forms: translate a coercion-error
 * marker into a node failure, else return the coerced value. (The check
 * is deliberately ONE helper — both forms must apply it identically.)
 */
function finishCoerced(
  out: string | string[] | { error: string },
): CodeNodeResult {
  if (typeof out === "object" && !Array.isArray(out) && "error" in out) {
    return { ok: false, error: (out as { error: string }).error };
  }
  return { ok: true, value: out as string | string[] };
}

/**
 * Execute a code-node body in the sandbox.
 *
 * @param code the node's `code` string (a function expression or module script)
 * @param ctx the resolved node context (inputs / args / map refs)
 * @param timeoutMs CPU budget for the body (defaults to workflows.codeNodeTimeoutMs default)
 * @returns `{ ok: true, value }` or `{ ok: false, error }` — never throws.
 */
export function runCodeNode(
  code: string,
  ctx: CodeNodeCtx,
  timeoutMs: number = DEFAULT_CODE_NODE_TIMEOUT_MS,
): CodeNodeResult {
  if (typeof code !== "string" || code.trim().length === 0) {
    return { ok: false, error: "code node body is empty" };
  }
  const effTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.trunc(timeoutMs)
      : DEFAULT_CODE_NODE_TIMEOUT_MS;

  // Host-free context keys: ONLY module / exports / ctx are exposed (plus
  // the JS language builtins the runtime always provides). Host globals are
  // NOT context keys — but this is a CPU-timeout boundary for trusted code,
  // not adversarial isolation (a `vm` escape to `process` is possible).
  const module = { exports: {} as Record<string, unknown> };
  const sandbox: Record<string, unknown> = {
    module,
    exports: module.exports,
    ctx,
  };
  const context = vm.createContext(sandbox);

  // -----------------------------------------------------------------------
  // Form 1: a single expression — `(ctx) => …`, `function (ctx) { … }`, or a
  // bare literal. Evaluated as `(<code>)` and, if a function, CALLED with
  // ctx — all inside ONE timed runInContext so an infinite loop in the body
  // is interrupted, not just the parse. A SyntaxError means the body is not a
  // single expression → fall through to the module form. Any other error
  // (runtime throw, timeout) is a node failure.
  // -----------------------------------------------------------------------
  {
    const wrapped = `(() => { const __v = (${code}); return typeof __v === "function" ? __v(ctx) : __v; })()`;
    let produced: unknown;
    let ran = false;
    try {
      const expr = new vm.Script(wrapped, {
        filename: "workflow-code-node.js",
      });
      produced = expr.runInContext(context, { timeout: effTimeout });
      ran = true;
    } catch (err) {
      if (err instanceof SyntaxError) {
        // Not a valid expression — fall through to the module form below.
      } else {
        return { ok: false, error: errMessage(err) };
      }
    }
    if (ran) {
      return finishCoerced(coerceOutput(produced));
    }
  }

  // -----------------------------------------------------------------------
  // Form 2: a module script — a statement block that assigns
  // `module.exports` (a function or a value). Executed and resolved inside
  // ONE timed runInContext; if exports is a function it is called with ctx.
  // -----------------------------------------------------------------------
  {
    const wrapped = `(() => { ${code}
      const __e = module.exports;
      if (typeof __e === "function") return __e(ctx);
      if (__e !== null && typeof __e === "object" && typeof __e.default === "function") return __e.default(ctx);
      return __e;
    })()`;
    let produced: unknown;
    try {
      const script = new vm.Script(wrapped, {
        filename: "workflow-code-node.js",
      });
      produced = script.runInContext(context, { timeout: effTimeout });
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }
    // "No value": the script ran but left the default exports object empty
    // (or never assigned it) — a code node that yields nothing is an error
    // rather than a silent "" (it almost always means a missing return).
    if (
      produced === module.exports &&
      Object.keys(produced as object).length === 0
    ) {
      return {
        ok: false,
        error:
          "code node produced no value (expected a function expression or a module.exports assignment)",
      };
    }
    return finishCoerced(coerceOutput(produced));
  }
}
