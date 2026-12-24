/**
 * HTTP idle-timeout alignment for non-interactive pi processes.
 *
 * pi builds ONE undici dispatcher at startup (`core/http-dispatcher.js`
 * `configureHttpDispatcher`) with `headersTimeout` = `bodyTimeout` = the
 * HTTP idle timeout, and installs it as the global dispatcher that every
 * `fetch` (i.e. every LLM request) goes through. The timeout is an *idle*
 * timeout: headersTimeout bounds the wait for response headers — for a
 * streaming completion on a self-hosted server, effectively the time to the
 * FIRST token. The default is 300_000 ms (5 min).
 *
 * The catch: only interactive mode re-applies the user's `httpIdleTimeoutMs`
 * setting. Every non-interactive entry point calls
 * `configureHttpDispatcher()` with NO argument, so it silently uses the
 * 5-minute default:
 *
 *   rpc-entry.js:9        configureHttpDispatcher()   // --mode rpc
 *   main.js:456           configureHttpDispatcher()   // -p / --mode json / sdk
 *   cli/setup.js:10       configureHttpDispatcher()
 *   interactive-mode.js:1480  configureHttpDispatcher(settings.getHttpIdleTimeoutMs())
 *
 * little-coder runs EVERY subagent — the subagent tool's parallel tasks and
 * every pipeline phase of /review, /review-project, /deep-plan, /deslop and
 * /readme — as a non-interactive child process. So on a machine where the
 * user set (say) `httpIdleTimeoutMs: "disabled"`, the TUI survives a slow
 * first token and the CHILD that is doing the actual work still dies at
 * 5 min: `Request timed out. (after 3 attempts)` from the provider client,
 * after which the phase fails and (for a pipeline) the run has to salvage or
 * resume. Observed on a local-model box: a README-WRITER phase that spent
 * ~17 minutes failing = 3 attempts x the 5-minute headers timeout.
 *
 * This module closes that gap WITHOUT patching pi: by the time an extension
 * initializes, the process has already installed its dispatcher, and undici
 * keeps the global dispatcher in a `Symbol.for` slot on `globalThis`
 * (`undici.globalDispatcher.2`, plus a legacy `.1`), so the object pi built
 * is reachable. We then rewrite the two numbers where they are actually
 * read:
 *
 *   - `Agent`/`ProxyAgent` build each `Client` lazily at dispatch time from a
 *     plain options bag held at `this[Symbol('options')]`, so patching that
 *     bag governs every client created afterwards;
 *   - `Client` copies the values into `this[Symbol('headers timeout')]` /
 *     `Symbol('body timeout')` at construction, so any already-created client
 *     is patched there too.
 *
 * Mutating pi's own dispatcher (rather than replacing it with a fresh
 * `EnvHttpProxyAgent`) is deliberate: pi's construction adds an `error`
 * listener to every client and pool
 * (`withUndiciErrorListener`) because undici can emit an internal Client
 * "error" while terminating a mid-stream fetch body, and without a listener
 * that is an uncaught EventEmitter error — i.e. a crashed process. A
 * replacement dispatcher would silently lose that guard. It also keeps pi's
 * proxy handling (`EnvHttpProxyAgent`), its `autoSelectFamilyAttemptTimeout`
 * and its pooling/factories exactly as pi configured them.
 *
 * The walk has to follow three kinds of edge, all verified against undici
 * 8.14 (`node_modules/undici/lib/dispatcher/{agent,pool,client}.js` and a
 * live request): `Agent → Symbol('no proxy agent'|'http proxy agent'|
 * 'https proxy agent')`, `Agent → Symbol('clients')` (a Map of per-origin
 * `Pool`s), and — the one that is easy to miss — `Pool → Symbol('clients')`
 * is a plain **Array** of live `Client`s. `fetch` never passes a per-request
 * timeout (undici's `web/fetch` contains no `headersTimeout` at all), so a
 * warm client's own `Symbol('headers timeout')` / `Symbol('body timeout')`
 * numbers are what actually govern an already-open connection: patching only
 * the option bags would leave a session's existing pool on the old value.
 *
 * Resolution order (see resolveHttpIdleTimeoutMs): an explicit
 * `LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS` env, then
 * `little_coder.http_idle_timeout_ms` in settings, then the user's own pi
 * `httpIdleTimeoutMs`; and when NONE of those is set, a raised default
 * applied to SUBAGENT CHILDREN ONLY (the interactive parent keeps pi's own
 * behavior, which it already honors natively). `0` disables the timeout.
 *
 * If anything about pi's/undici's internals changes so that the walk finds
 * nothing to patch, this fails SAFE: pi's timeout stays exactly as it is and
 * the module reports why (never throws).
 */

import {
  readGlobalSettingsDoc,
  resolveKey,
  resolveLittleCoderSettings,
} from "./little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "./project-trust.mjs";

/** The raised default for subagent children when nobody configured anything. */
export const DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/** Env escape hatch: leave pi's HTTP idle timeout exactly as pi set it. */
export const DISABLE_ENV = "LITTLE_CODER_NO_HTTP_IDLE_TIMEOUT";

/** Env override for this process (children inherit it from their parent). */
export const TIMEOUT_ENV = "LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS";

/** Settings key (same `little_coder` namespace / trust rules as every key). */
export const SETTINGS_KEY = "http_idle_timeout_ms";

const SLOT_KEYS = [
  Symbol.for("undici.globalDispatcher.2"),
  Symbol.for("undici.globalDispatcher.1"),
];

/** True in a little-coder subagent child (the runner sets this for every spawn). */
export function isSubagentProcess() {
  return process.env.LITTLE_CODER_SUBAGENT === "1";
}

/** Opt-out flag spelling: 1 / true / yes / on (case-insensitive). */
function isTruthyFlag(value) {
  if (typeof value === "number") return value > 0;
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * Parse a configured timeout the way pi's own `parseHttpIdleTimeoutMs` does
 * (a non-negative integer number of ms; "disabled" means 0), plus the
 * spellings our own settings use ("off"/"none"/"" → not configured).
 *
 * @returns {number|null} ms (0 = disabled), or null when the value does not
 *   express a timeout at all (absent, empty, malformed).
 */
export function parseHttpIdleTimeoutMs(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "") return null;
    if (trimmed === "disabled" || trimmed === "off" || trimmed === "none") {
      return 0;
    }
    return parseHttpIdleTimeoutMs(Number(trimmed));
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

/**
 * Decide the timeout for THIS process.
 *
 * @param {{
 *   envValue?: unknown,        // LITTLE_CODER_HTTP_IDLE_TIMEOUT_MS
 *   settingValue?: unknown,    // little_coder.http_idle_timeout_ms
 *   piValue?: unknown,         // the user's pi httpIdleTimeoutMs (absent = never set)
 *   subagent?: boolean,        // true in a subagent child
 * }} [input]
 * @returns {{ ms: number|null, source: "env"|"setting"|"pi"|"default-child"|"off"|"pi-default" }}
 *   `ms: null` means "do not touch what pi installed".
 */
export function resolveHttpIdleTimeoutMs(input = {}) {
  if (isTruthyFlag(process.env?.[DISABLE_ENV])) {
    return { ms: null, source: "off" };
  }
  const env = parseHttpIdleTimeoutMs(input.envValue);
  if (env !== null) return { ms: env, source: "env" };
  const setting = parseHttpIdleTimeoutMs(input.settingValue);
  if (setting !== null) return { ms: setting, source: "setting" };
  const pi = parseHttpIdleTimeoutMs(input.piValue);
  if (pi !== null) return { ms: pi, source: "pi" };
  // Nothing configured: raise it only where pi is known to ignore the
  // setting — the child processes little-coder spawns.
  if (input.subagent) {
    return { ms: DEFAULT_CHILD_HTTP_IDLE_TIMEOUT_MS, source: "default-child" };
  }
  return { ms: null, source: "pi-default" };
}

/** Read every configured input for this process (settings files + env). */
export function readHttpIdleTimeoutConfig(cwd) {
  let settingValue;
  let piValue;
  try {
    const resolved = resolveLittleCoderSettings(cwd);
    // Trust-gated like every other little_coder key: an untrusted repo
    // cannot supply its own value (same call the security-relevant getters
    // use — fail-closed to the global/pkg scopes when trust is unknown).
    const trusted = isProjectTrustedFailClosed(
      cwd ?? process.cwd(),
      resolved.defaultProjectTrust,
    );
    settingValue = resolveKey(resolved, SETTINGS_KEY, trusted);
  } catch {
    settingValue = undefined;
  }
  try {
    const doc = readGlobalSettingsDoc();
    if (doc && typeof doc === "object" && !Array.isArray(doc)) {
      piValue = doc.httpIdleTimeoutMs;
    }
  } catch {
    piValue = undefined;
  }
  return {
    envValue: process.env?.[TIMEOUT_ENV],
    settingValue,
    piValue,
    subagent: isSubagentProcess(),
  };
}

// ── the dispatcher walk ───────────────────────────────────────────────────

/**
 * The global dispatcher pi installed, or undefined. Both slot spellings are
 * checked because undici's `setGlobalDispatcher` writes the current (`.2`)
 * and legacy (`.1`) slots, and a differently-versioned undici copy reads
 * whichever it knows.
 */
export function getGlobalDispatcher() {
  for (const slot of SLOT_KEYS) {
    const d = globalThis[slot];
    if (d && typeof d.dispatch === "function") return d;
  }
  return undefined;
}

const OPTION_BAG_TIMEOUTS = ["headersTimeout", "bodyTimeout"];
const CLIENT_TIMEOUT_SYMBOL_NAMES = new Set([
  "headers timeout",
  "body timeout",
]);
const RECURSE_SYMBOL_MAX = 64;
const VISIT_MAX = 256;

/**
 * Rewrite the idle timeouts inside an already-installed dispatcher graph.
 *
 * Walks `root`'s symbol-keyed properties (that is where undici keeps
 * `options`, the composed `no proxy agent` / `https proxy agent`, and the
 * per-origin `clients` map) and patches:
 *   - options bags (objects carrying a numeric headersTimeout/bodyTimeout),
 *     which govern every client created from now on;
 *   - live clients' own `headers timeout` / `body timeout` fields.
 *
 * Bounded (VISIT_MAX nodes, symbol-keyed edges only) and never throws.
 *
 * @param {number} ms  0 disables the timeout.
 * @param {{dispatch?: unknown}} [root]  defaults to the installed global
 *   dispatcher. Typed structurally (not `unknown`) so the dispatch-probe
 *   below is checkjs-clean; any undici Dispatcher satisfies it.
 * @returns {{ ok: boolean, patched: string[], already?: number, reason?: string }}
 *   `ok` is true when the dispatcher is (or already was) at `ms`; `patched`
 *   lists what changed, `already` counts fields that already held `ms`.
 */
export function applyHttpIdleTimeoutMs(ms, root = getGlobalDispatcher()) {
  if (!Number.isInteger(ms) || ms < 0) {
    return { ok: false, patched: [], reason: `invalid ms: ${String(ms)}` };
  }
  if (!root || typeof root.dispatch !== "function") {
    return {
      ok: false,
      patched: [],
      reason: "no global dispatcher installed",
    };
  }

  const patched = [];
  let already = 0;
  const seen = new Set([root]);
  /** @type {Array<{node: any, path: string}>} */
  const queue = [{ node: root, path: "dispatcher" }];
  let visited = 0;

  while (queue.length > 0 && visited < VISIT_MAX) {
    const { node, path } = queue.shift();
    visited++;
    if (!node || (typeof node !== "object" && typeof node !== "function")) {
      continue;
    }

    // 1) numeric timeout fields on this node itself (live Client instances).
    for (const sym of safeSymbols(node)) {
      if (!CLIENT_TIMEOUT_SYMBOL_NAMES.has(String(sym.description))) continue;
      if (typeof node[sym] !== "number") continue;
      if (node[sym] === ms) {
        already++;
        continue;
      }
      node[sym] = ms;
      patched.push(`${path}[${String(sym.description)}]`);
    }
    // A node may also hold its timeouts as plain fields (undici's option
    // bags do). Scoped to plain objects and dispatchers so that class
    // instances reached incidentally through the walk are never scribbled on.
    if (isPlainObject(node) || typeof node.dispatch === "function") {
      for (const field of OPTION_BAG_TIMEOUTS) {
        if (!Object.prototype.hasOwnProperty.call(node, field)) continue;
        if (typeof node[field] !== "number") continue;
        if (node[field] === ms) {
          already++;
          continue;
        }
        node[field] = ms;
        patched.push(`${path}.${field}`);
      }
    }

    // 2) symbol-keyed children: option bags, composed agents, client maps.
    for (const sym of safeSymbols(node)) {
      const name = String(sym.description);
      let value;
      try {
        value = node[sym];
      } catch {
        continue;
      }
      if (value === null || value === undefined) continue;

      if (value instanceof Map) {
        // e.g. Agent's `clients` map (per-origin pools) — recurse into the
        // values, which are the pools/clients holding the live timeouts.
        let edges = 0;
        for (const [key, entry] of value) {
          if (edges++ >= RECURSE_SYMBOL_MAX) break;
          const label = `${path}[${name}:${String(key).slice(0, 48)}]`;
          if (entry && !seen.has(entry) && seen.size < VISIT_MAX) {
            seen.add(entry);
            queue.push({ node: entry, path: label });
          }
        }
        continue;
      }

      if (Array.isArray(value)) {
        // undici's Pool keeps its live Client instances in a PLAIN ARRAY
        // (`this[Symbol('clients')] = []`), and each Client carries its own
        // `headers timeout` / `body timeout` numbers — the values that
        // actually govern a WARM, already-open connection. Without this edge,
        // a re-apply would only reach option bags (i.e. only clients created
        // afterwards) and a pool with live sockets would keep the old
        // timeout, which is exactly the case that matters when the operator
        // raises the value mid-session.
        let edges = 0;
        for (const [i, entry] of value.entries()) {
          if (edges++ >= RECURSE_SYMBOL_MAX) break;
          if (
            entry &&
            typeof entry === "object" &&
            !seen.has(entry) &&
            seen.size < VISIT_MAX
          ) {
            seen.add(entry);
            queue.push({ node: entry, path: `${path}[${name}#${i}]` });
          }
        }
        continue;
      }

      if (typeof value === "object" || typeof value === "function") {
        // An options bag is a plain object with numeric timeout fields; it is
        // patched in place (and NOT recursed as a dispatcher — it has no
        // symbol children worth walking, but walking it is harmless).
        if (!seen.has(value) && seen.size < VISIT_MAX) {
          seen.add(value);
          queue.push({ node: value, path: `${path}[${name}]` });
        }
      }
    }
  }

  if (patched.length === 0) {
    if (already > 0) {
      // Nothing to change: the dispatcher is already at exactly this value
      // (a re-apply, or the two mechanisms agreeing). That is success.
      return { ok: true, patched, already };
    }
    return {
      ok: false,
      patched,
      already,
      reason:
        "no headersTimeout/bodyTimeout fields found on the installed dispatcher " +
        "(undici/pi internals changed; pi's own timeout is left in force)",
    };
  }
  return { ok: true, patched, already };
}

function safeSymbols(obj) {
  try {
    return Object.getOwnPropertySymbols(obj);
  } catch {
    return [];
  }
}

/** A `{}`-prototyped object (an undici option bag, not a class instance). */
function isPlainObject(v) {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Read → resolve → apply, for a process that is starting up.
 *
 * Returns the decision (never throws, never notifies — the caller decides how
 * loud to be). `applied` is false when the resolution said "don't touch pi"
 * or when the walk found nothing.
 *
 * @param {{cwd?: string, now?: () => number}} [opts]
 */
export function installHttpIdleTimeout(opts = {}) {
  const decision = resolveHttpIdleTimeoutMs(
    readHttpIdleTimeoutConfig(opts.cwd),
  );
  if (decision.ms === null) {
    return { ...decision, applied: false };
  }
  const result = applyHttpIdleTimeoutMs(decision.ms);
  return {
    ...decision,
    applied: result.ok,
    dispatcher: getGlobalDispatcher(),
    ...result,
  };
}
