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
 * non-coercible output) is reported as `{ ok: false, error }`. Promise and
 * thenable results are rejected explicitly: this synchronous API cannot await
 * them, and serializing a Promise directly would incorrectly produce `{}`.
 * A code node is user-authored data — a bad body must fail the NODE, not crash
 * the process.
 */

import vm from "node:vm";
import { types as utilTypes } from "node:util";
import { DEFAULT_CODE_NODE_TIMEOUT_MS } from "../_shared/workflow-def.mjs";

/** Human-readable message for an unknown thrown value. */
function errMessage(err: unknown): string {
  try {
    if (err instanceof Error) return err.message;
  } catch {
    // Fall through to guarded conversion for hostile thrown values.
  }
  try {
    const message = (err as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {
    // A hostile getter must not escape the never-throws boundary.
  }
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}

function readProperty(value: unknown, key: string): unknown {
  if (value === null || value === undefined) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

const ASYNC_CODE_NODE_ERROR =
  "code node returned a Promise; async code nodes are not supported";

/**
 * Recognize native Promises across VM realms and thenables without allowing a
 * hostile property access to escape. Native Promise rejections are observed
 * with no-op handlers before the node result is rejected, so they cannot become
 * unhandled rejections later.
 */
function isPromiseResult(value: unknown): boolean {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  )
    return false;
  try {
    if (utilTypes.isPromise(value)) {
      try {
        Promise.prototype.then.call(
          value,
          () => undefined,
          () => undefined,
        );
      } catch {
        // A hostile Promise species constructor can reject the direct call.
        // Promise.resolve provides a guarded rejection hook in that case.
        try {
          void Promise.resolve(value).catch(() => undefined);
        } catch {
          // Observation must never break the never-throws boundary.
        }
      }
      return true;
    }
  } catch {
    // A revoked proxy can fail the brand check. Fall through to guarded
    // thenable detection; coerceOutput still protects serialization.
  }
  return typeof readProperty(value, "then") === "function";
}

/** Copy only own enumerable keys into a __proto__/constructor-safe dictionary. */
function ownDictionary(value: unknown): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (value === null || typeof value !== "object") return out;
  try {
    for (const key of Object.keys(value)) {
      try {
        Object.defineProperty(out, key, {
          value: (value as Record<string, unknown>)[key],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } catch {
        // Skip a hostile entry without losing the remaining context keys.
      }
    }
  } catch {
    // A revoked proxy or hostile ownKeys hook yields an empty dictionary.
  }
  return out;
}

/** Normalize caller-provided context without invoking hostile conversions. */
function normalizeCodeNodeCtx(
  ctx: CodeNodeCtx | null | undefined,
): CodeNodeCtx {
  const source =
    ctx !== null && typeof ctx === "object"
      ? (ctx as unknown as Record<string, unknown>)
      : {};
  const normalized: CodeNodeCtx = {
    inputs: ownDictionary(
      readProperty(source, "inputs"),
    ) as CodeNodeCtx["inputs"],
    args: ownDictionary(readProperty(source, "args")) as CodeNodeCtx["args"],
  };
  const item = readProperty(source, "item");
  const index = readProperty(source, "index");
  const count = readProperty(source, "count");
  if (typeof item === "string") normalized.item = item;
  if (typeof index === "number") normalized.index = index;
  if (typeof count === "number") normalized.count = count;
  return normalized;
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
 * null/undefined → "". Promise/thenable results and values that cannot be
 * represented (circular JSON) return a `{ error }` marker.
 */
function coerceOutput(v: unknown): string | string[] | { error: string } {
  try {
    if (isPromiseResult(v)) return { error: ASYNC_CODE_NODE_ERROR };
    if (typeof v === "string") return v;
    if (Array.isArray(v)) {
      // Use the intrinsic method so null-prototype arrays still work. A
      // null-prototype object element (or another bad String conversion) is
      // reported as a node failure rather than escaping as a TypeError.
      return Array.prototype.map.call(v, (x: unknown) =>
        typeof x === "string"
          ? x
          : x === null || x === undefined
            ? ""
            : String(x),
      ) as string[];
    }
    if (v === null || v === undefined) return "";
    if (
      typeof v === "number" ||
      typeof v === "boolean" ||
      typeof v === "bigint"
    ) {
      return String(v);
    }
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
  if (
    out !== null &&
    typeof out === "object" &&
    !Array.isArray(out) &&
    Object.prototype.hasOwnProperty.call(out, "error")
  ) {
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
  try {
    if (typeof code !== "string" || code.trim().length === 0) {
      return { ok: false, error: "code node body is empty" };
    }
    const effTimeout =
      typeof timeoutMs === "number" &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0
        ? Math.trunc(timeoutMs)
        : DEFAULT_CODE_NODE_TIMEOUT_MS;

    // Host-free context keys: ONLY module / exports / ctx are exposed (plus
    // the JS language builtins the runtime always provides). Host globals are
    // NOT context keys — but this is a CPU-timeout boundary for trusted code,
    // not adversarial isolation (a `vm` escape to `process` is possible).
    const safeCtx = normalizeCodeNodeCtx(ctx);
    const module = { exports: {} as Record<string, unknown> };
    const sandbox: Record<string, unknown> = {
      module,
      exports: module.exports,
      ctx: safeCtx,
    };
    const context = vm.createContext(sandbox, {
      // Drain Promise microtasks while runInContext's timeout is active. Without
      // afterEvaluate, a post-await CPU loop runs after the timeout has ended.
      microtaskMode: "afterEvaluate",
    });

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
      // A directly assigned Promise has no enumerable keys and would
      // otherwise be mistaken for the default empty exports object.
      if (isPromiseResult(produced)) {
        return { ok: false, error: ASYNC_CODE_NODE_ERROR };
      }
      // "No value": the script ran but left the default exports object empty
      // (or never assigned it) — a code node that yields nothing is an error
      // rather than a silent "" (it almost always means a missing return).
      if (
        produced === module.exports &&
        produced !== null &&
        typeof produced === "object" &&
        Object.keys(produced).length === 0
      ) {
        return {
          ok: false,
          error:
            "code node produced no value (expected a function expression or a module.exports assignment)",
        };
      }
      return finishCoerced(coerceOutput(produced));
    }
  } catch (err) {
    return { ok: false, error: errMessage(err) };
  }
}
