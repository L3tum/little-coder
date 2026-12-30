// Shared atomic + locked JSON settings writer for little-coder — the ONE
// implementation of the write protocol that every writer of the user's
// settings files delegates to:
//
//   - the TS extensions' updateGlobalSettings (permission-gate /allow /deny)
//     via _shared/little-coder-settings.mjs (loaded through jiti);
//   - the subagent extension's little-coder.settings block (model/thinking
//     overrides, subagent_level, trustProjectAgents) via settings.ts
//     (loaded through jiti);
//   - the plain-.mjs launcher (bin/little-coder.mjs step 8, via
//     bin/launcher-internal.mjs writeGlobalSettingsJson).
//
// The lock-FREE atomic write protocol (0600 temp + rename, O_EXCL | O_NOFOLLOW
// temp, symlink refusal) lives in the sibling atomic-write.mjs and is
// re-exported from here for the TS importers; callers that deliberately
// write WITHOUT the shared settings lock (the launcher's update-check cache)
// import atomic-write.mjs directly.
//
// Plain dependency-light ESM (node:fs + proper-lockfile, which is a direct
// little-coder dependency): importable both from the launcher's native ESM
// and from jiti-loaded TS (tsc type-checks the .ts importers against the
// sibling settings-write.d.mts).
//
// Protocol (parity with the old duplicated writers):
//   1. the ENTIRE read-modify-write runs under a proper-lockfile lock on the
//      settings FILE PATH — the resource key must be the file, NOT its
//      directory: proper-lockfile keeps a module-global in-process registry
//      keyed on the resource, and a directory key makes two different files
//      in the same dir (settings.json + the little-coder-*.json sidecars) one
//      shared slot — the second in-process lock() overwrites the first's
//      registry entry, either release deletes the still-armed lock's entry,
//      and its mtime-refresh timer then throws `TypeError … reading
//      'updateTimeout'` as an uncaughtException (process death). Cross-
//      process exclusion is the per-file sidecar on disk, unchanged — with a
//      sidecar lockfile at <settings.json>.lock (realpath: false) two
//      little-coder processes (a session's /allow vs the launcher's
//      quietStartup stamp) cannot clobber each other, and the re-read under
//      the lock prevents a lost update;
//   2. retries on ELOCKED are a MANUAL 10 × ~20 ms ASYNC loop (proper-
//      lockfile's sync API refuses `retries`, and the async `retries`
//      option would pull in a second retry implementation — the manual
//      loop keeps one, and is async, so no busy-wait blocks the event
//      loop); on exhaustion the promise REJECTS naming the lock path;
//   3. the write is atomic: <settings.json>.tmp-<pid> created with
//      O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW at 0o600, written, then renamed
//      over the target — a reader never sees a torn file, a stale temp from
//      a crashed writer (pid reuse / crash between create and rename) is
//      unlinked and retried once, and a planted symlink is never followed
//      (the protocol itself lives in atomic-write.mjs);
//   4. fail-safe: by default a malformed existing file is REFUSED (never
//      clobbered) — updateSettingsFile reports it as {ok:false} with one
//      reconciled message (the TS wording), which the launcher wrapper
//      re-throws. Machine-state callers may opt into repair:true, which
//      salvages complete records before writing.
//
// ASYNC ONLY, on purpose: a sync entry point could only retry ELOCKED by
// spinning the CPU (proper-lockfile's sync API never retries itself), and
// after the migration every production caller is already async.
//
// LOCATION WARNING: _shared/ must stay under .pi/extensions/ so jiti-loaded
// TS extensions can import it (tsc checks them against the sibling .d.mts).
// Relocating this directory requires updating every bin/ import edge and the
// relative import in little-coder-settings.mjs first.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import lockfile from "proper-lockfile";
import { atomicWriteJson, atomicWriteText } from "./atomic-write.mjs";

// Re-exported for the TS importers (settings-write.d.mts declares them):
// the implementations live in atomic-write.mjs (shared with the lock-free
// launcher cache writer).
export { atomicWriteJson, atomicWriteText };

const SETTINGS_LOCK_MAX_ATTEMPTS = 10;
const SETTINGS_LOCK_DELAY_MS = 20;
// A lock held longer than this is considered abandoned and reaped.
// Raised from 10 s to 30 s: the critical section is a tiny JSON
// read-modify-write that never legitimately runs near 10 s, so a 10 s
// staleness let a second writer reap a legitimately-held lock (suspend /
// slow disk) and interleave two read-modify-write cycles (lost update).
// 30 s is well above any realistic critical section while still reaping a
// truly-crashed writer. (proper-lockfile's own default is max(2000, …).)
const SETTINGS_LOCK_STALE_MS = 30_000;

// Production defaults for the lock retry budget. Injectable per call via
// updateSettingsFile's opts ({ staleMs, maxRetries, retryDelayMs }) so tests
// can drive the concurrent-writers case to completion without a fixed
// ~200 ms wall-clock budget.
const DEFAULT_LOCK_OPTS = {
  staleMs: SETTINGS_LOCK_STALE_MS,
  maxRetries: SETTINGS_LOCK_MAX_ATTEMPTS,
  retryDelayMs: SETTINGS_LOCK_DELAY_MS,
};

const errMsg = (err) => (err instanceof Error ? err.message : String(err));

// Machine-state files are small accounting documents, but a damaged file can
// still contain a large prompt graph. Bound the salvage work so a corrupt
// file cannot spend an unbounded amount of time under the settings lock.
const MACHINE_RECOVERY_MAX_SOURCE_CHARS = 8 * 1024 * 1024;
const MACHINE_RECOVERY_MAX_ATTEMPTS = 64;

function machineRecoveryClosers(stack) {
  let closers = "";
  for (let i = stack.length - 1; i >= 0; i--) {
    closers += stack[i] === "{" ? "}" : "]";
  }
  return closers;
}

/**
 * Salvage the longest complete JSON-object prefix of a damaged machine-state
 * document. The scanner ignores braces inside strings and records candidate
 * cut points at commas and closing brackets. At each cut we close the still
 * open containers and let JSON.parse validate the result; an incomplete final
 * record is therefore dropped while earlier complete records survive.
 *
 * This is deliberately a best-effort recovery policy, not a JSON5 parser:
 * arbitrary garbage still becomes a fresh document, and non-object roots are
 * never resurrected. The bounded candidate/attempt limits keep recovery
 * fail-safe for hostile or very large files.
 *
 * @param {string} raw
 * @returns {Record<string, unknown> | null}
 */
function recoverMachineDocument(raw) {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MACHINE_RECOVERY_MAX_SOURCE_CHARS
  ) {
    return null;
  }

  const cuts = [];
  const stack = [];
  let inString = false;
  let escaped = false;
  const recordCut = (index) => {
    cuts.push({ index, stack: stack.slice() });
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch === "}" || ch === "]") {
      const open = ch === "}" ? "{" : "[";
      if (stack[stack.length - 1] === open) {
        stack.pop();
        const parent = stack[stack.length - 1];
        // A close is useful only when it completes the root, a top-level
        // field, or a top-level array element. Nested closes are handled by
        // the enclosing record's boundary instead.
        if (
          stack.length === 0 ||
          (stack.length === 1 && parent === "{") ||
          (stack.length === 2 && parent === "[" && stack[0] === "{")
        ) {
          recordCut(i + 1);
        }
      }
      continue;
    }
    if (ch === ",") {
      const top = stack[stack.length - 1];
      // Only commas at a top-level field or top-level array-element
      // boundary are recovery cuts. A comma inside a partially written
      // record must not make that record look complete.
      if (
        (top === "{" && stack.length === 1) ||
        (top === "[" && stack.length === 2)
      ) {
        recordCut(i);
        recordCut(i + 1);
      }
    }
  }
  const finalCut = { index: raw.length, stack: stack.slice() };

  // Cuts were recorded in source order. Try the longest prefixes first so a
  // recoverable document retains as many live records as possible. While a
  // nested record is unfinished, try its boundary cuts before the raw-end
  // candidate so the partial record is dropped rather than closed as `{}`.
  cuts.reverse();
  if (stack.length <= 1) cuts.unshift(finalCut);
  else cuts.push(finalCut);
  const seen = new Set();
  let attempts = 0;
  let examined = 0;
  for (const cut of cuts) {
    if (attempts >= MACHINE_RECOVERY_MAX_ATTEMPTS) break;
    if (examined++ >= MACHINE_RECOVERY_MAX_ATTEMPTS * 4) break;
    let prefix = raw.slice(0, cut.index).trimEnd();
    // A cut immediately after a comma leaves a trailing separator. Removing
    // it makes the preceding complete value/array element parseable.
    while (prefix.endsWith(",")) prefix = prefix.slice(0, -1).trimEnd();
    if (!prefix) continue;
    // Do not turn a just-opened container (or a key awaiting its value) into
    // an empty/partial record merely because we closed the containers.
    const last = prefix[prefix.length - 1];
    if (last === "{" || last === "[" || last === ":") continue;
    const candidate = prefix + machineRecoveryClosers(cut.stack);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    attempts++;
    try {
      const doc = JSON.parse(candidate);
      if (doc && typeof doc === "object" && !Array.isArray(doc)) return doc;
    } catch {
      // This cut is inside a token/string or has malformed syntax; try the
      // next shorter complete prefix.
    }
  }

  // If even the object prefix is unusable, preserve a leading schema version
  // when it is still readable. In particular, WebUI's future-version guard
  // must not mistake a damaged v:2 document for an empty v:1 document.
  const versionMatch =
    /^\s*\{\s*"v"\s*:\s*("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?|true|false|null)/.exec(
      raw,
    );
  if (versionMatch) {
    try {
      return { v: JSON.parse(versionMatch[1]) };
    } catch {
      // fall through to the fresh-document policy
    }
  }
  return null;
}

/**
 * Acquire the settings lock ASYNC (resource = the settings FILE PATH, sidecar
 * lockfile at <settings.json>.lock, realpath: false, explicit stale).
 *
 * The resource key is the file path, deliberately NOT the directory: two
 * different files in the same dir (settings.json vs the little-coder-*.json
 * sidecars in the agent dir) must be holdable CONCURRENTLY within one
 * process. proper-lockfile's in-process registry is keyed on the resource,
 * so a directory key lets the second lock() overwrite the first's entry and
 * the first release delete the second's — the orphaned lock's refresh timer
 * then crashes the process (`reading 'updateTimeout'`). Cross-process
 * exclusion still comes from the per-file sidecar on disk.
 *
 * Retries ELOCKED (default 10 × ~20 ms, injectable via `opts`);
 * non-ELOCKED errors reject immediately; exhaustion rejects with an error
 * naming the lock path.
 *
 * Resolves to the release function — `const release = await
 * acquireSettingsLock(p); try { … } finally { await release(); }`
 * (proper-lockfile's async `lock` resolves to a release wrapper, not a
 * bare Promise<void>).
 */
export async function acquireSettingsLock(settingsPath, opts = {}) {
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_OPTS.staleMs;
  const maxRetries = opts.maxRetries ?? DEFAULT_LOCK_OPTS.maxRetries;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_LOCK_OPTS.retryDelayMs;
  const dir = dirname(settingsPath);
  mkdirSync(dir, { recursive: true });
  const lockPath = `${settingsPath}.lock`;
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // proper-lockfile 4.x: `await lock(file, options)` resolves to the
      // (not-yet-invoked) release function; calling it unlocks.
      //
      // RESOURCE = the file path itself (see the docstring): the in-process
      // registry key must be per-file, or two files in the same dir clobber
      // each other's entries and an orphaned refresh timer kills the
      // process. The sidecar below is what makes the lock cross-process.
      return await lockfile.lock(settingsPath, {
        realpath: false,
        lockfilePath: lockPath,
        stale: staleMs,
        // Never crash a session on an ECOMPROMISED throw: proper-lockfile's
        // DEFAULT onCompromised throws, and its mtime-refresh timers are
        // unref'd — a throw there lands as an uncaughtException and kills
        // the process. Compromise only happens after a >staleMs event-loop
        // stall (another process's reaper took our sidecar) or a manual rm,
        // where cross-process exclusion is already best-effort; absorbing
        // it (refresh chain stops, release stays clean) is strictly safer
        // than dying mid-RMW. The stale-reaper on the acquire path is the
        // recovery route for the dead-holder sidecar this can leave.
        onCompromised: () => {
          /* absorbed — see comment above */
        },
      });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : undefined;
      // Non-ELOCKED errors are not retryable — reject raw immediately.
      if (code !== "ELOCKED") throw error;
      lastError = error;
      // Final attempt: break to the descriptive rejection below (it names
      // the lock file — the lock tests assert on it). Rethrowing the raw
      // ELOCKED would make that message unreachable (its text is just
      // "Lock file is already being held", no path).
      if (attempt === maxRetries) break;
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  if (lastError instanceof Error)
    throw new Error(
      `could not acquire settings lock ${lockPath}: ${lastError.message}`,
    );
  throw new Error(`could not acquire settings lock ${lockPath}`);
}

/**
 * Read-modify-write a settings file under the shared lock. `mutate`
 * receives the parsed top-level JSON document (a plain object; {} when the
 * file does not exist yet) and may modify it in place. Idempotent mutates
 * are applied to a FRESH under-lock read, so a concurrent writer's change
 * is not clobbered. `mutate` may be SYNC or ASYNC: an async settle is
 * awaited WHILE the lock is held, so a mutate that consults async state
 * (e.g. the outbox reaper's non-blocking recycled-pid probe) cannot race
 * a second writer — the read-modify-write stays atomic. Returning `false`
 * from `mutate` skips the write entirely (no-op update — e.g. an /allow of
 * an already-allowed prefix): the file's mtime is left untouched and the
 * result is still `{ ok: true, … }` with the read document.
 *
 * `opts` (optional) = `{ staleMs?, maxRetries?, retryDelayMs?, repair? }`
 * tunes the lock retry budget (production defaults in DEFAULT_LOCK_OPTS);
 * `repair: true` changes the malformed-source policy (see below) and is
 * meant for MACHINE-WRITTEN state files, not human settings. Repair first
 * salvages complete records from the damaged document where possible; it
 * only falls back to a fresh `{}` when no object prefix can be recovered.
 *
 * NEVER rejects: every failure (lock exhaustion, unreadable file,
 * malformed JSON, non-object root, write error) is returned as
 * `{ ok: false, path, error }`. The ONE reconciled malformed message
 * ("existing <basename> is malformed JSON — fix it before saving: …")
 * names the file actually being written (settings.json or
 * pi-better-openai.json — same writer, any settings file) and is the
 * contract both the TS delegate (returned as {ok:false}) and the
 * launcher delegate (re-thrown) expose.
 *
 * Malformed-source policy: by default an existing file that fails to
 * parse (or is not a JSON object) REFUSES the write — a human-edited
 * settings file is never silently clobbered. With `repair: true` such a
 * document (including a zero-length one) is instead repaired under the
 * lock: the mutate runs against a recovered object prefix, and
 * the result carries `repaired: <why>`. Complete records in the damaged
 * prefix are retained; if no object prefix can be salvaged, the base is a
 * fresh `{}`. This is deliberate for machine state (e.g. the concurrency
 * slot file): a corrupted accounting file must self-heal at the next write —
 * permanently refusing every update would brick the feature over a one-off
 * truncated file, while retaining recoverable live records avoids turning
 * that repair into an over-admission. The next successful write restores
 * valid JSON, so the repair is one-shot.
 */
export async function updateSettingsFile(settingsPath, mutate, opts = {}) {
  let release;
  try {
    release = await acquireSettingsLock(settingsPath, opts);
  } catch (err) {
    return { ok: false, path: settingsPath, error: errMsg(err) };
  }
  try {
    let doc = {};
    let repaired;
    if (existsSync(settingsPath)) {
      let raw;
      try {
        raw = readFileSync(settingsPath, "utf-8");
      } catch (err) {
        return {
          ok: false,
          path: settingsPath,
          error: `cannot read existing settings: ${errMsg(err)}`,
        };
      }
      let parsed;
      let bad;
      let badError;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        bad = "malformed JSON";
        badError = err;
      }
      if (
        !bad &&
        (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      ) {
        bad = "not a JSON object";
      }
      if (bad) {
        if (!opts.repair) {
          return {
            ok: false,
            path: settingsPath,
            error:
              bad === "malformed JSON"
                ? `existing ${basename(settingsPath)} is malformed JSON — fix it before saving: ${errMsg(badError)}`
                : `existing ${basename(settingsPath)} is ${bad}`,
          };
        }
        // Machine state: retain every complete record we can salvage from the
        // damaged source. Only when that is impossible start from a fresh
        // document under the same lock; the mutate below writes valid JSON,
        // healing the file one-shot.
        doc = recoverMachineDocument(raw) ?? {};
        repaired = badError ? `${bad}: ${errMsg(badError)}` : bad;
      } else {
        doc = parsed;
      }
    }
    // A mutate that returns false is a no-op (nothing changed under the
    // lock): skip the write so the file's mtime is left untouched.
    // `await` also settles an ASYNC mutate under the lock (a sync mutate
    // costs one microtask — behavior unchanged).
    const skipWrite = (await mutate(doc)) === false;
    if (!skipWrite) atomicWriteJson(settingsPath, doc);
    return repaired
      ? { ok: true, path: settingsPath, value: doc, repaired }
      : { ok: true, path: settingsPath, value: doc };
  } catch (err) {
    return { ok: false, path: settingsPath, error: errMsg(err) };
  } finally {
    try {
      await release();
    } catch {
      // best-effort release; a failed unlock does not change the result
      // of the read-modify-write above
    }
  }
}
