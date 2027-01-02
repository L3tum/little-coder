// Shared reader for the `little_coder` namespace in pi's settings files, with
// correct per-repo / per-user / package-default precedence.
//
// Background: benchmark-profiles' original `loadSettings()` read the
// package-root `.pi/settings.json` first, then `~/.pi/agent/settings.json`,
// first whole-file match wins. Because the shipped package file always
// contains a `little_coder` block, that meant:
//   1. the user's actual repo (<cwd>/.pi/settings.json) was never read —
//      "per-repo profiles" did not exist;
//   2. the global file's little_coder block was never read either —
//      per-user profiles were silently dead.
//
// This module fixes both: it reads all three scopes and merges per top-level
// key, project → global → pkg-shipped, first scope that HAS the key wins
// (no deep merge — matching the repo's "deliberately avoid deep merging"
// stance in llama-cpp-provider's mergeProviders).
//
// Malformed/missing files never throw — that scope simply contributes
// nothing (mirrors loadConfig in permission-gate and pi-vcc's readJson).
//
// The resolver is unmemoized: every call re-reads the three small files, so
// settings edits apply mid-session on the next turn/operation (behavior
// improvement — this also dissolves the per-extension stale-memo trap:
// each importer's jiti instance no longer caches).
//
// CANONICAL GLOBAL PRECEDENCE (single implementation, see the "GLOBAL
// settings document" section below): the typed getters
// (readGlobalSettingsDoc / getMaxConcurrency / getQueueMaxWaitMs /
// getUserWaitTools) read ONLY the global file —
// `$PI_CODING_AGENT_DIR/settings.json` or `~/.pi/agent/settings.json` —
// with NO project (<cwd>/.pi/settings.json) scope, NO pkg-shipped scope and
// NO trust gate. That matches the semantics every former local reader
// (concurrency.mjs, skill-inject, subagent/settings.ts) always had for
// these machine-wide / user-wide values; a per-repo override of
// `max_concurrency` never existed, so nothing changes. The project → global
// → pkg merge (resolveLittleCoderSettings / resolveKey) is a DIFFERENT, also
// canonical, precedence for the namespace consumers (benchmark-profiles,
// token-limit-guard, …) and is unaffected.
//
// Reconciliation note (2024 settings-read consolidation): the former local
// readers diverged only in plumbing, never in values — skill-inject fell
// back to `{}` on a missing/malformed file while concurrency.mjs fell back
// to `null` (reconciled here: readGlobalSettingsDoc returns `null`; each
// caller keeps its own fallback shape at its boundary), and
// subagent/settings.ts cached on mtime-only while the others cached on
// mtime+size (reconciled here: the shared `fileFreshnessKey`, strictly more
// sensitive — same file, same defaults, same PI_CODING_AGENT_DIR handling).
//
// This dir intentionally has no `index.ts`, so the launcher's extension
// auto-discovery skips it — it is a library imported by the real extensions.
// No pi runtime imports here: unit-testable and cheap under jiti.
//
// Shipped as plain `.mjs` (types in the sibling `.d.mts`) so the plain-.mjs
// launcher can import it natively, exactly like settings-write.mjs.
//
// NOTE: this module is read-only in its reader functions, but it ALSO exports
// one writer — `updateGlobalSettings` (see the "writing the GLOBAL settings
// file" section below) — which persists per-repo bash allowlists into the
// user's global settings.json via the shared settings-write.mjs protocol.
//
// LOCATION WARNING: _shared/ must stay under .pi/extensions/ so jiti-loaded
// TS extensions can import it. Relocating it (e.g. to a top-level shared/)
// would first require making pkgSettingsRoot() (below, the "three levels up"
// hop) env/manifest-driven and updating every bin/ import edge.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizePath } from "./atomic-write.mjs";
import { fileFreshnessKey } from "./freshness.mjs";
import { updateSettingsFile } from "./settings-write.mjs";

/** Absolute spelling which retains raw symlink/.. ordering. */
function absoluteRaw(value) {
  const text = String(value);
  return isAbsolute(text) ? text : `${process.cwd()}${sep}${text}`;
}

/** Append fixed path components without path.join collapsing a raw `..`. */
function appendRaw(base, ...parts) {
  let out = String(base);
  if (out.length === 0) out = process.cwd();
  for (const part of parts) out = `${out}${sep}${part}`;
  return out;
}

/** Canonical settings filename, or null for an unsafe/dangling alias. */
function canonicalSettingsFile(value) {
  const canonical = canonicalizePath(value);
  return canonical.invalid || canonical.dangling ? null : canonical.path;
}

/**
 * pi's agent dir: $PI_CODING_AGENT_DIR (with `~` / `~/x` expansion, same
 * convention as bin/little-coder.mjs step 8) or ~/.pi/agent.
 * @returns {string}
 */
export function getAgentDir() {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (env && env.trim().length > 0) {
    if (env === "~") return homedir();
    if (env.startsWith("~/")) return homedir() + env.slice(1);
    // Keep `..` intact until the settings reader has followed symlinks in
    // kernel order; resolve() here would erase a preceding link/.. alias.
    return absoluteRaw(env);
  }
  return join(homedir(), ".pi", "agent");
}

/**
 * The little-coder package root (shipped .pi/settings.json lives here).
 * _shared/ is <pkgRoot>/.pi/extensions/_shared, so three levels up.
 * LITTLE_CODER_PKG_ROOT overrides for tests.
 * @returns {string}
 */
export function pkgSettingsRoot() {
  const override = process.env.LITTLE_CODER_PKG_ROOT;
  if (override && override.trim().length > 0) return absoluteRaw(override);
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..", "..");
}

/**
 * Read one settings file. Returns null when the file is missing, malformed,
 * or has no usable `little_coder` object — never throws.
 *
 * Freshness-cached (same convention as `globalSettingsDocCache` below, and
 * the reason `resolveLittleCoderSettings` can claim "edits apply next
 * turn" without re-parsing on every tool_call):
 *   - path-keyed Map, so a PI_CODING_AGENT_DIR / LITTLE_CODER_PKG_ROOT
 *     change between calls is a miss (never a cross-env stale hit);
 *   - EVERY call pays exactly one lstat (`fileFreshnessKey`, mtime-ns +
 *     size). A hit requires the key to match, so any external rewrite of
 *     the file (different bytes, size, or mtime-ns) forces a fresh
 *     read+parse on the very next call — a stale scope value cannot outlive
 *     one call. This is load-bearing for security: permission-gate's
 *     allow/deny prefixes come through here, so a settings file flipped by
 *     another process takes effect immediately, while unchanged files are
 *     served without open()/read()/JSON.parse().
 *   - a missing/unstatable file returns null on the lstat alone (same
 *     result as the former `existsSync` check — lstat fails wherever
 *     existsSync's stat-based probe does too, e.g. an unreadable parent
 *     dir) and is never cached;
 *   - malformed / non-object documents are never cached (fresh re-read
 *     every call, as before, so a healed file is picked up immediately).
 * Cache-hit results are returned VERBATIM (by reference): callers must
 * treat `namespace` / `defaultProjectTrust` as read-only (same contract as
 * `readGlobalSettingsDoc`'s document).
 * @param {string} path
 * @returns {{namespace: Record<string, unknown> | null, defaultProjectTrust: string | null} | null}
 */
export function readLittleCoderScope(path) {
  const file = canonicalSettingsFile(path);
  if (file === null) return null; // unsafe/dangling alias: fail closed
  const key = fileFreshnessKey(file);
  if (key === null) return null; // missing / unstatable: null, not cached
  const hit = littleCoderScopeCache.get(file);
  if (hit && hit.key === key) return hit.result;
  const result = readLittleCoderScopeUncached(file);
  if (result !== null) littleCoderScopeCache.set(file, { key, result });
  return result;
}

/**
 * The scope freshness cache. See `readLittleCoderScope` for the invalidation
 * story (lstat mtime-ns+size key, checked on every read).
 */
const littleCoderScopeCache = new Map();

/**
 * Read + parse one settings file with no caching (the pre-cache body of
 * `readLittleCoderScope`, kept verbatim so the cache only adds a key check
 * in front of identical read/validate logic).
 * @param {string} path
 * @returns {{namespace: Record<string, unknown> | null, defaultProjectTrust: string | null} | null}
 */
function readLittleCoderScopeUncached(path) {
  if (!existsSync(path)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const ns = raw.little_coder;
  const namespace =
    ns && typeof ns === "object" && !Array.isArray(ns)
      ? /** @type {Record<string, unknown>} */ (ns)
      : null;
  const dpt = raw.defaultProjectTrust;
  if (namespace) installSettingAliases(namespace);
  return {
    namespace,
    defaultProjectTrust: typeof dpt === "string" && dpt.length > 0 ? dpt : null,
  };
}

/**
 * Test helper: drop the little_coder scope freshness cache so the next read
 * re-reads disk. Needed only by tests that rewrite a scope file with
 * byte-identical mtime-ns AND size (a real edit changes the key on its
 * own); mirrors `clearGlobalSettingsDocCache`.
 */
export function clearLittleCoderScopeCache() {
  littleCoderScopeCache.clear();
}

// ── camelCase/snake_case key compatibility ───────────────────────────────
// Settings are persisted in snake_case, while a few consumers use camelCase
// runtime shapes (notably workflows). Keep the persisted spelling canonical,
// but install non-enumerable aliases so either spelling has identical reads
// and writes. The aliases do not change JSON, Object.keys, or deep equality.

const generatedAliases = new WeakMap();

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Convert a fixed settings key to its canonical snake_case spelling. */
function canonicalSettingsKey(key) {
  return String(key)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function camelSettingsKey(key) {
  return String(key).replace(/_([a-z0-9])/g, (_, letter) =>
    letter.toUpperCase(),
  );
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function defineOwn(value, key, descriptor) {
  Object.defineProperty(value, key, {
    configurable: true,
    ...descriptor,
  });
}

/** @typedef {false | "map" | "all"} SettingsAliasMode */
/**
 * Generated alias getters carry a private marker so cleanup never removes a
 * user-defined accessor which happens to use the same property name.
 * @typedef {(() => unknown) & {__littleCoderSettingsAlias?: boolean}} SettingsAliasGetter
 */

/**
 * @param {(() => unknown) | undefined} getter
 * @returns {boolean}
 */
function isSettingsAliasGetter(getter) {
  const aliasGetter = /** @type {SettingsAliasGetter | undefined} */ (getter);
  return aliasGetter?.__littleCoderSettingsAlias === true;
}

function clearSettingAliases(value) {
  const aliases = generatedAliases.get(value);
  if (!aliases) return;
  for (const alias of aliases) {
    if (!hasOwn(value, alias)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, alias);
    // Only remove properties installed by this module; never remove a real
    // user key which happens to collide with an alias.
    if (isSettingsAliasGetter(descriptor?.get)) {
      delete value[alias];
    }
  }
  generatedAliases.delete(value);
}

/**
 * Install non-enumerable camel/snake aliases recursively. Exact keys always
 * win over aliases; aliases are accessors, so assigning through either spelling
 * updates the same underlying property.
 */
// Dynamic maps must keep their user-defined keys. "map" preserves only the
// immediate map keys; "all" also preserves nested prefix/path/scope keys.
const DYNAMIC_MAP_KEYS = new Set([
  "model_profiles",
  "projects",
  "subagent_models",
  "subagent_thinking",
  "session_id_headers",
]);
const PRESERVE_ALL_KEYS = new Set(["bash_allow", "paths", "prefixes"]);

/** @param {SettingsAliasMode} [mode=false] */
function installSettingAliases(value, seen = new WeakSet(), mode = false) {
  if (!isPlainRecord(value) && !Array.isArray(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const childMode = mode === "all" ? "all" : false;
    for (const entry of value) installSettingAliases(entry, seen, childMode);
    return value;
  }

  clearSettingAliases(value);
  if (mode !== false) {
    // Dynamic map/path keys are user data, not setting names. Never collapse
    // or alias them; only normalize fixed objects nested inside a map entry.
    for (const key of Object.keys(value)) {
      installSettingAliases(value[key], seen, mode === "all" ? "all" : false);
    }
    return value;
  }

  // If a hand-built/legacy object contains both spellings, canonicalize the
  // collision before installing aliases so both property names read one value.
  for (const key of Object.keys(value)) {
    const canonical = canonicalSettingsKey(key);
    if (key !== canonical && hasOwn(value, canonical)) delete value[key];
  }
  for (const key of Object.keys(value)) {
    /** @type {SettingsAliasMode} */
    let childMode = false;
    if (PRESERVE_ALL_KEYS.has(canonicalSettingsKey(key))) childMode = "all";
    else if (DYNAMIC_MAP_KEYS.has(canonicalSettingsKey(key))) childMode = "map";
    installSettingAliases(value[key], seen, childMode);
  }
  const aliases = new Set();
  for (const key of Object.keys(value)) {
    for (const alias of [canonicalSettingsKey(key), camelSettingsKey(key)]) {
      if (alias === key || hasOwn(value, alias)) continue;
      /** @type {SettingsAliasGetter} */
      const get = function () {
        return value[key];
      };
      get.__littleCoderSettingsAlias = true;
      const set = function (next) {
        const normalized = canonicalizeSettingsKeys(next);
        installSettingAliases(normalized);
        defineOwn(value, key, {
          value: normalized,
          writable: true,
          enumerable: true,
        });
      };
      defineOwn(value, alias, {
        get,
        set,
        enumerable: false,
      });
      aliases.add(alias);
    }
  }
  if (aliases.size > 0) generatedAliases.set(value, aliases);
  return value;
}

/** Canonicalize fixed keys in place, preserving dynamic map/path keys. */
/** @param {SettingsAliasMode} [mode=false] */
function canonicalizeSettingsKeys(value, mode = false, seen = new WeakSet()) {
  if (!isPlainRecord(value) && !Array.isArray(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const childMode = mode === "all" ? "all" : false;
    for (const entry of value) canonicalizeSettingsKeys(entry, childMode, seen);
    return value;
  }

  clearSettingAliases(value);
  const preserve = mode === "map" || mode === "all";
  const entries = Object.keys(value).map((key) => ({
    oldKey: key,
    key: preserve ? key : canonicalSettingsKey(key),
    value: value[key],
  }));
  // If both spellings are present, the already-canonical key wins. Normal
  // writes go through the alias setter and therefore do not create this
  // ambiguous state in the first place.
  const unique = new Map();
  for (const pass of ["canonical", "alias"]) {
    for (const entry of entries) {
      const isCanonical = entry.oldKey === entry.key;
      if ((pass === "canonical") !== isCanonical) continue;
      if (!unique.has(entry.key)) unique.set(entry.key, entry);
    }
  }
  for (const key of Object.keys(value)) delete value[key];
  for (const [key, entry] of unique) {
    defineOwn(value, key, {
      value: entry.value,
      writable: true,
      enumerable: true,
    });
    /** @type {SettingsAliasMode} */
    let childMode = false;
    if (mode === "all") childMode = "all";
    else if (PRESERVE_ALL_KEYS.has(key)) childMode = "all";
    else if (DYNAMIC_MAP_KEYS.has(key)) childMode = "map";
    canonicalizeSettingsKeys(entry.value, childMode, seen);
  }
  return value;
}

/** Find an own key by exact spelling first, then camel/snake equivalence. */
function findSettingKey(record, key) {
  if (!isPlainRecord(record) || typeof key !== "string") return null;
  const canonical = canonicalSettingsKey(key);
  // The persisted/canonical spelling wins if a legacy object contains both.
  if (key !== canonical && hasOwn(record, canonical)) return canonical;
  if (hasOwn(record, key)) return key;
  if (hasOwn(record, canonical)) return canonical;
  for (const candidate of Object.keys(record)) {
    if (canonicalSettingsKey(candidate) === canonical) return candidate;
  }
  return null;
}

function readSettingPath(record, key) {
  if (!isPlainRecord(record) || typeof key !== "string") {
    return { found: false, value: undefined };
  }
  // An exact dotted key is a legitimate dynamic key and takes precedence over
  // treating the same string as a path.
  const exact = findSettingKey(record, key);
  if (exact !== null) return { found: true, value: record[exact] };
  const segments = key.split(".");
  let current = record;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const actual = findSettingKey(current, segment);
    if (actual === null) return { found: false, value: undefined };
    current = current[actual];
    if (index < segments.length - 1 && !isPlainRecord(current)) {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

function prepareSettingsDocumentForWrite(doc) {
  if (!isPlainRecord(doc) || !isPlainRecord(doc.little_coder)) return;
  canonicalizeSettingsKeys(doc.little_coder);
  installSettingAliases(doc.little_coder);
}

// A mutation callback can REPLACE a nested object and then write through a
// legacy alias in the same callback. Install aliases lazily through a deep
// proxy as well as before/after the callback, so that replacement objects
// cannot strand a new value under a parallel camelCase key. Dynamic map keys
// retain their mode and are never normalized as fixed setting names.
const settingsProxyCache = new WeakMap();
const settingsProxyRaw = new WeakMap();

function settingsChildMode(key) {
  const canonical = canonicalSettingsKey(String(key));
  if (PRESERVE_ALL_KEYS.has(canonical)) return "all";
  if (DYNAMIC_MAP_KEYS.has(canonical)) return "map";
  return "fixed";
}

function rawSettingsProxy(value) {
  return settingsProxyRaw.get(value) ?? value;
}

function prepareSettingsProxyTarget(target, mode) {
  if (mode === "fixed") installSettingAliases(target);
  else if (mode === "map" || mode === "all")
    installSettingAliases(target, new WeakSet(), mode);
}

function wrapSettingsProxy(value, mode) {
  if (!isPlainRecord(value) && !Array.isArray(value)) return value;
  const target = rawSettingsProxy(value);
  if (mode === "raw") return target;
  let modes = settingsProxyCache.get(target);
  if (!modes) {
    modes = new Map();
    settingsProxyCache.set(target, modes);
  }
  const cached = modes.get(mode);
  if (cached) return cached;

  const prepareValue = (child, childMode) => {
    const raw = rawSettingsProxy(child);
    if (childMode === "raw") return raw;
    prepareSettingsProxyTarget(raw, childMode);
    return raw;
  };
  const childModeFor = (key) => {
    if (mode === "root") return key === "little_coder" ? "fixed" : "raw";
    if (mode === "all") return "all";
    if (mode === "map") return "fixed";
    return settingsChildMode(key);
  };
  const handler = {
    get(targetObject, property, receiver) {
      prepareSettingsProxyTarget(targetObject, mode);
      const value = Reflect.get(targetObject, property, receiver);
      return wrapSettingsProxy(value, childModeFor(property));
    },
    set(targetObject, property, value, receiver) {
      prepareSettingsProxyTarget(targetObject, mode);
      const raw = prepareValue(value, childModeFor(property));
      const actualProperty =
        mode === "fixed" && typeof property === "string"
          ? canonicalSettingsKey(property)
          : property;
      // Object.prototype.__proto__ is a setter, so Reflect.set would change
      // the target's prototype instead of creating the settings key. Define
      // an own data property explicitly for this otherwise-valid JSON key.
      if (actualProperty === "__proto__") {
        return Reflect.defineProperty(targetObject, actualProperty, {
          value: raw,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return Reflect.set(targetObject, actualProperty, raw, receiver);
    },
    defineProperty(targetObject, property, descriptor) {
      prepareSettingsProxyTarget(targetObject, mode);
      let actualProperty = property;
      if (
        mode === "fixed" &&
        typeof property === "string" &&
        ("value" in descriptor || "writable" in descriptor)
      ) {
        const canonical = canonicalSettingsKey(property);
        const current = Reflect.getOwnPropertyDescriptor(
          targetObject,
          property,
        );
        if (
          property !== canonical &&
          hasOwn(targetObject, canonical) &&
          isSettingsAliasGetter(current?.get)
        )
          actualProperty = canonical;
      }
      const next = { ...descriptor };
      if ("value" in next)
        next.value = prepareValue(next.value, childModeFor(property));
      return Reflect.defineProperty(targetObject, actualProperty, next);
    },
    deleteProperty(targetObject, property) {
      prepareSettingsProxyTarget(targetObject, mode);
      let actualProperty = property;
      if (mode === "fixed" && typeof property === "string") {
        const canonical = canonicalSettingsKey(property);
        const current = Reflect.getOwnPropertyDescriptor(
          targetObject,
          property,
        );
        if (
          property !== canonical &&
          hasOwn(targetObject, canonical) &&
          isSettingsAliasGetter(current?.get)
        )
          actualProperty = canonical;
      }
      return Reflect.deleteProperty(targetObject, actualProperty);
    },
  };
  const proxy = new Proxy(target, handler);
  modes.set(mode, proxy);
  settingsProxyRaw.set(proxy, target);
  return proxy;
}

/**
 * Per-key merge: for each top-level key of `little_coder`, the first scope
 * (project → global → pkg) that HAS the key wins. No deep merge.
 * @param {Record<string, unknown> | null} project
 * @param {Record<string, unknown> | null} global
 * @param {Record<string, unknown> | null} pkg
 * @returns {Record<string, unknown>}
 */
export function mergeNamespaces(project, global, pkg) {
  const scopes = [project, global, pkg].filter(isPlainRecord);
  /** @type {Record<string, unknown>} */
  const merged = Object.create(null);
  const winners = new Map();
  for (const scope of scopes) {
    const keys = Object.keys(scope).sort((a, b) => {
      const aExact = a === canonicalSettingsKey(a);
      const bExact = b === canonicalSettingsKey(b);
      return aExact === bExact ? 0 : aExact ? -1 : 1;
    });
    for (const key of keys) {
      const logical = canonicalSettingsKey(key);
      const previous = winners.get(logical);
      if (!previous) {
        winners.set(logical, { scope, key });
      } else if (
        previous.scope === scope &&
        key === logical &&
        previous.key !== logical
      ) {
        // An exact canonical spelling beats an alias in the same scope.
        winners.set(logical, { scope, key });
      }
    }
  }
  const mergedAliases = new Set();
  for (const [logical, winner] of winners) {
    const value = winner.scope[winner.key];
    try {
      installSettingAliases(value);
    } catch {
      // Keep the merged value readable even for frozen hand-built scopes.
    }
    defineOwn(merged, winner.key, {
      value,
      writable: true,
      enumerable: true,
    });
    const aliases = new Set();
    for (const alias of [logical, camelSettingsKey(logical)]) {
      if (alias === winner.key || hasOwn(merged, alias)) continue;
      /** @type {SettingsAliasGetter} */
      const get = function () {
        return merged[winner.key];
      };
      get.__littleCoderSettingsAlias = true;
      const set = function (next) {
        merged[winner.key] = next;
      };
      defineOwn(merged, alias, { get, set, enumerable: false });
      aliases.add(alias);
      mergedAliases.add(alias);
    }
  }
  if (mergedAliases.size > 0) generatedAliases.set(merged, mergedAliases);
  return merged;
}

/**
 * Resolve the `little_coder` namespace with project → global → pkg precedence.
 * `cwd` defaults to process.cwd(). Per-file freshness-cached via
 * `readLittleCoderScope`: every call lstats the three files, and a file
 * unchanged since the last read (same mtime-ns + size key) is served from
 * the parse cache — so settings edits STILL apply mid-session on the next
 * turn/operation (any rewrite changes the key → fresh read), while steady-
 * state calls pay 3 lstats instead of 3 open/read/parse cycles.
 * @param {string} [cwd]
 * @returns {{merged: Record<string, unknown>, project: Record<string, unknown> | null, global: Record<string, unknown> | null, pkg: Record<string, unknown> | null, defaultProjectTrust: string | null}}
 */
export function resolveLittleCoderSettings(cwd) {
  const effectiveCwd = cwd ?? process.cwd();
  // appendRaw is intentional: join(effectiveCwd, ...) would lexically turn
  // repo/link/.. into repo before readLittleCoderScope can follow link.
  const project =
    readLittleCoderScope(appendRaw(effectiveCwd, ".pi", "settings.json"))
      ?.namespace ?? null;
  const globalRead = readLittleCoderScope(
    appendRaw(getAgentDir(), "settings.json"),
  );
  const pkg =
    readLittleCoderScope(appendRaw(pkgSettingsRoot(), ".pi", "settings.json"))
      ?.namespace ?? null;

  return {
    merged: mergeNamespaces(project, globalRead?.namespace ?? null, pkg),
    project,
    global: globalRead?.namespace ?? null,
    pkg,
    defaultProjectTrust: globalRead?.defaultProjectTrust ?? null,
  };
}

/**
 * Resolve a single `little_coder` key with trust-gated precedence.
 *
 * `trusted` (project trust): when true, the project (per-repo) scope wins if
 * it HAS the key; when false, the project scope is ignored entirely and the
 * global → pkg-shipped fallback applies (an untrusted repo can never supply
 * its own value for a security-relevant key). This is the single
 * implementation of the trust-gated per-key precedence that the consumers
 * (token-limit-guard, benchmark-profiles) previously re-derived by hand.
 *
 * For `trusted === true` this is exactly `resolved.merged[key]`; for
 * `trusted === false` it is `mergeNamespaces(null, global, pkg)[key]`.
 *
 * @param {{project: Record<string, unknown> | null, global: Record<string, unknown> | null, pkg: Record<string, unknown> | null}} resolved
 *   The object returned by resolveLittleCoderSettings (or any object with
 *   project/global/pkg scopes).
 * @param {string} key
 * @param {boolean} trusted
 * @returns {unknown} undefined when no in-scope scope has the key.
 */ export function resolveKey(resolved, key, trusted) {
  if (!isPlainRecord(resolved) || typeof key !== "string") return undefined;
  const scopes = trusted
    ? [resolved.project, resolved.global, resolved.pkg]
    : [resolved.global, resolved.pkg];
  for (const scope of scopes) {
    const result = readSettingPath(scope, key);
    if (!result.found || result.value === undefined) continue;
    // Hand-built resolution objects (and older callers) may not have gone
    // through the JSON reader, so install aliases at the read boundary too.
    try {
      installSettingAliases(result.value);
    } catch {
      // Frozen/hand-built objects still retain exact-key lookup behavior.
    }
    return result.value;
  }
  return undefined;
}

// ── GLOBAL settings document: the single freshness-cached reader ───────────
// One cached read of the global settings.json document, shared by every
// subsystem that needs a raw machine-wide / user-wide value (the typed
// getters below, and any future importer). It replaced three independent
// local readers that each kept their own cache of the SAME file:
//   - concurrency.mjs's readGlobalSettingsDoc (mtime+size key, path-keyed,
//     successful reads cached only);
//   - skill-inject's readSettings (same keying, `{}` fallback);
//   - subagent/settings.ts's readSettings (mtime-only key — the weakest;
//     superseded by the mtime+size fileFreshnessKey).
// Caching rules (unchanged from the strongest former reader):
//   - path-keyed Map, so a PI_CODING_AGENT_DIR change between calls is a
//     miss (never a cross-env stale hit);
//   - key is `${mtimeMs}:${size}` via one lstat (fileFreshnessKey) — a live
//     settings edit (the shared locked writer rewrites the file) changes the
//     key, so the next read re-parses automatically;
//   - ONLY successful reads are cached: a missing or malformed file returns
//     null without caching (re-stat per call, so a fixed file is picked up);
//   - the parsed document is returned VERBATIM (a non-object root like an
//     array is still "successfully parsed"); shape checks live in the
//     callers (the typed getters below, skill-inject's `{}` fallback).
// The document is cached by reference: callers must not MUTATE it (the
// former skill-inject reader did `s.little_coder ??= {}` on a cache miss —
// that only ever ADDED an empty namespace, which no getter reads, so it is
// observationally inert; new callers should treat the doc as read-only).

const globalSettingsDocCache = new Map();

/**
 * Read + parse the global settings.json document
 * (`$PI_CODING_AGENT_DIR/settings.json` or `~/.pi/agent/settings.json`),
 * freshness-cached (see the section note above).
 * @returns {unknown} the parsed JSON document (any root type), or null when
 *   the file is missing or malformed (never throws; failures are never
 *   cached).
 */
export function readGlobalSettingsDoc() {
  const path = canonicalSettingsFile(appendRaw(getAgentDir(), "settings.json"));
  if (path === null) return null;
  const key = fileFreshnessKey(path);
  if (key !== null) {
    const hit = globalSettingsDocCache.get(path);
    if (hit && hit.key === key) return hit.doc;
  }
  try {
    const doc = JSON.parse(readFileSync(path, "utf-8"));
    if (isPlainRecord(doc) && isPlainRecord(doc.little_coder)) {
      installSettingAliases(doc.little_coder);
    }
    if (key !== null) globalSettingsDocCache.set(path, { key, doc });
    return doc;
  } catch {
    return null; // missing / malformed — never cached (re-stat per call)
  }
}

/**
 * Test helper: drop the global-settings freshness cache so the next
 * read re-reads disk (the freshness key normally invalidates on any real
 * write; this is for tests that rewrite a file with identical mtime+size).
 */
export function clearGlobalSettingsDocCache() {
  globalSettingsDocCache.clear();
}

// ── typed getters for machine-wide / user-wide settings ─────────────────────
// The ONE implementation of each value (former duplicates: concurrency.mjs
// readMaxConcurrency/readQueueMaxWaitMs/readUserWaitTools and
// subagent/settings.ts getMaxConcurrency/getQueueMaxWaitMs — identical
// defaults/fallbacks, now a single code path). Precedence: global file only
// (see the CANONICAL GLOBAL PRECEDENCE note in the header). Every getter is
// fail-safe: missing/malformed file or invalid value → the documented
// default; none of them ever throws.

/**
 * Extract the `little_coder` namespace from a raw settings document.
 * @param {unknown} doc
 * @returns {Record<string, unknown> | undefined} undefined for a missing /
 *   non-object document or a non-object `little_coder` value.
 */
function globalLittleCoder(doc) {
  const ns =
    doc && typeof doc === "object" && !Array.isArray(doc)
      ? // doc is a parsed JSON object here; the namespace key is read
        // through a record view (targeted cast — the shape is runtime-
        // validated by the typeof/Array.isArray guards above).
        /** @type {Record<string, unknown>} */ (doc).little_coder
      : undefined;
  return ns && typeof ns === "object" && !Array.isArray(ns)
    ? /** @type {Record<string, unknown>} */ (ns)
    : undefined;
}

/** Default cap when `little_coder.max_concurrency` is missing/invalid/non-positive. */
export const DEFAULT_MAX_CONCURRENCY = 8;
/**
 * Bounded queue wait (ms) — the DEFAULT when the optional
 * `little_coder.concurrency_queue_max_wait_ms` setting is missing/invalid.
 * Must stay finite: the bound is the nested-delegation deadlock breaker
 * (no "wait forever").
 */
export const DEFAULT_QUEUE_MAX_WAIT_MS = 10 * 60 * 1000;
/**
 * Hard cap on the bounded queue wait (ms): 1 hour. The setting is clamped to
 * this value so an absurdly large user setting still honors the
 * "no wait-forever" guarantee.
 */
export const MAX_QUEUE_WAIT_MS = 60 * 60 * 1000;
/**
 * Default cap on concurrent ACTIVE (queued + running) subagent runs in ONE
 * process — the in-process backpressure in front of the machine-wide slot
 * pool. See getMaxQueuedSubagents().
 */
export const DEFAULT_MAX_QUEUED_SUBAGENTS = 64;
/**
 * Default "user-wait" tool names: tool calls that block until a HUMAN
 * responds (an interactive question, a plan review in the browser, or a
 * 'Command not on the allowlist — run it?' sandbox prompt). While a top-level session
 * is blocked on such a call it does no work, so the concurrency extension
 * releases the session's slot and re-acquires it when the call returns.
 */
export const DEFAULT_USER_WAIT_TOOLS = [
  "ask_user",
  "plannotator_submit_plan",
  "dangerous_tool",
];

/**
 * Read `little_coder.max_concurrency` (global machine-wide cap on
 * concurrent pi instances) from the global settings file (freshness-cached
 * document — see readGlobalSettingsDoc). A finite number ≥ 1 is floored to
 * an integer; invalid / non-object / non-positive → DEFAULT_MAX_CONCURRENCY
 * (8 — never 0, never "unlimited"). Never throws.
 * @returns {number}
 */
export function getMaxConcurrency() {
  const value = globalLittleCoder(readGlobalSettingsDoc())?.max_concurrency;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_CONCURRENCY;
}

/**
 * Read `little_coder.concurrency_queue_max_wait_ms` (bounded queue wait, ms)
 * from the global settings file (freshness-cached document). A finite number
 * ≥ 1 is floored to an integer millisecond count and clamped to
 * MAX_QUEUE_WAIT_MS (1 hour, never larger); missing / invalid /
 * non-positive → DEFAULT_QUEUE_MAX_WAIT_MS (10 min). There is deliberately
 * no "wait forever" value — the bound is the nested-delegation deadlock
 * breaker. Re-read on every call so a live settings edit takes effect for
 * the NEXT wait (the edit changes the file's freshness key → cache miss).
 * Never throws.
 * @returns {number}
 */
export function getQueueMaxWaitMs() {
  const value = globalLittleCoder(
    readGlobalSettingsDoc(),
  )?.concurrency_queue_max_wait_ms;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.min(Math.floor(value), MAX_QUEUE_WAIT_MS);
  }
  return DEFAULT_QUEUE_MAX_WAIT_MS;
}

/**
 * Read `little_coder.max_queued_subagents` — the cap on concurrent ACTIVE
 * (queued or running) subagent runs WITHIN ONE PROCESS, enforced by the
 * subagent runner before a task ever enters the machine-wide slot queue.
 * A model can fan out far past the slot pool (hundreds of parallel tasks);
 * without a bound, every excess task becomes a waiter in the shared queue
 * (timer, temp files, notice churn) whose deadline ends in a refused or
 * uncounted run — backpressure at the ENTRY is cheaper and earlier than
 * queueing work that cannot run. Past the cap a runAgent call fails fast
 * with a retryable "too many subagent runs active" error instead of
 * queueing. `0` = unlimited (pure slot-pool gating); missing/invalid →
 * DEFAULT_MAX_QUEUED_SUBAGENTS. Never throws.
 * @returns {number}
 */
export function getMaxQueuedSubagents() {
  const value = globalLittleCoder(
    readGlobalSettingsDoc(),
  )?.max_queued_subagents;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_QUEUED_SUBAGENTS;
}

/**
 * Read `little_coder.concurrency_user_wait_tools` from the global settings
 * file (freshness-cached document): an array of trimmed, non-empty
 * tool-name strings. Any array value is honored as the user's explicit
 * choice — entries that are non-strings or blank are dropped, so an
 * all-invalid array becomes `[]` (feature disabled); only missing / null /
 * NON-array values / read failure fall back to DEFAULT_USER_WAIT_TOOLS.
 * Re-read on every call so a live settings edit applies to the NEXT
 * user-wait tool call (the edit changes the file's freshness key → cache
 * miss). Never throws.
 * @returns {string[]}
 */
export function getUserWaitTools() {
  const value = globalLittleCoder(
    readGlobalSettingsDoc(),
  )?.concurrency_user_wait_tools;
  if (Array.isArray(value)) {
    // An explicit array is the user's choice: an empty array = feature
    // disabled; invalid entries (non-strings, blank) are dropped, so an
    // all-invalid array also filters down to [] (same effect). Only a
    // NON-array value falls back to the default list.
    return value
      .filter((t) => typeof t === "string" && t.trim().length > 0)
      .map((t) => t.trim());
  }
  return DEFAULT_USER_WAIT_TOOLS;
}

// ── writing the GLOBAL settings file ────────────────────────────────────────
// The read path above is deliberately side-effect free. This is the one place
// that writes, used by permission-gate's /allow and /deny commands to persist
// per-repo bash allowlists into the user's own settings file.
//
// The actual lock + atomic-write protocol lives in the shared writer
// (settings-write.mjs — the ONE implementation, also delegated to by the
// plain-.mjs launcher's writeGlobalSettingsJson). This module is a thin
// ASYNC delegate: it resolves the agent dir and keeps the {ok, path,
// error?} shape.

/** @param {unknown} err @returns {string} */
function settingsErrMsg(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Read-modify-write the GLOBAL (per-user) settings file —
 * `$PI_CODING_AGENT_DIR/settings.json` or `~/.pi/agent/settings.json`.
 *
 * `mutate` receives the parsed top-level JSON document (a plain object) and
 * may modify it in place. Every other top-level key (and every other
 * `little_coder` key) is preserved. The write is atomic (temp file +
 * rename), creates the agent dir if missing, and the entire
 * read-modify-write runs under the shared proper-lockfile lock (see
 * settings-write.mjs for the protocol: async 10 × ~20 ms ELOCKED retry,
 * O_EXCL 0o600 temp, rename), so two little-coder processes writing at
 * once cannot clobber each other.
 *
 * Fail-safe: if the file exists but is malformed JSON (or not a plain
 * object) the write is REFUSED and an error is returned — a corrupt settings
 * file is never clobbered.
 *
 * Async (the ELOCKED retry loop must not busy-wait the event loop).
 * Never throws: every failure (lock exhaustion, read/parse refusal, write
 * error) is returned as `{ ok: false, error }`.
 *
 * @param {(doc: Record<string, unknown>) => void} mutate
 * @returns {Promise<{ok: boolean, path: string, error?: string}>}
 */
export async function updateGlobalSettings(mutate) {
  const rawPath = appendRaw(getAgentDir(), "settings.json");
  const path = canonicalSettingsFile(rawPath);
  if (path === null) {
    return {
      ok: false,
      path: rawPath,
      error: "unsafe or dangling global settings path",
    };
  }
  try {
    const result = await updateSettingsFile(path, async (doc) => {
      // Normalize existing aliases before the callback so assigning through a
      // camelCase alias updates the canonical snake_case property.
      prepareSettingsDocumentForWrite(doc);
      const mutation = await mutate(wrapSettingsProxy(doc, "root"));
      // Also cover replacement objects and direct defineProperty writes.
      prepareSettingsDocumentForWrite(doc);
      return mutation;
    });
    if (result.ok) return { ok: true, path };
    return { ok: false, path, error: result.error };
  } catch (err) {
    return { ok: false, path, error: settingsErrMsg(err) };
  }
}

/**
 * Read pi's OWN (non-`little_coder`) top-level settings keys `shellPath` /
 * `shellCommandPrefix` — the same two values pi's settings manager feeds
 * to the built-in bash tool (`getShellPath()` / `getShellCommandPrefix()`).
 *
 * Precedence matches pi's settings manager exactly: project
 * (`<cwd>/.pi/settings.json`) deep-merged OVER global
 * (`<agentDir>/settings.json`) — for two scalar string keys, "project wins
 * when present". A missing file, malformed JSON, or non-string value
 * contributes nothing; the result is always a plain object (never throws).
 *
 * Used by permission-gate's dangerous_tool so an approved command runs
 * with the SAME shell semantics as the built-in bash tool (a user who
 * configured `shellPath` / `shellCommandPrefix` in settings gets both here
 * too — without this, the approval would execute under the stock shell
 * and silently drop their venv-activation prefix).
 *
 * @param {string} [cwd] defaults to process.cwd()
 * @returns {{shellPath?: string, shellCommandPrefix?: string}}
 */
export function readShellSettings(cwd) {
  const out = {};
  const effectiveCwd = cwd ?? process.cwd();
  // Highest precedence first (project beats global, like pi's merge).
  const scopes = [
    appendRaw(effectiveCwd, ".pi", "settings.json"),
    appendRaw(getAgentDir(), "settings.json"),
  ];
  for (const key of ["shellPath", "shellCommandPrefix"]) {
    for (const candidate of scopes) {
      const path = canonicalSettingsFile(candidate);
      if (path === null) continue;
      try {
        if (!existsSync(path)) continue;
        const raw = JSON.parse(readFileSync(path, "utf-8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const v = raw[key];
        if (typeof v === "string" && v.trim() !== "") {
          out[key] = v;
          break;
        }
      } catch {
        // missing/malformed file — contributes nothing (fail-safe)
      }
    }
  }
  return out;
}
