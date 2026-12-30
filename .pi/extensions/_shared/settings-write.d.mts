// Type declarations for settings-write.mjs (the shared atomic + locked JSON
// settings writer). Sibling `.d.mts` next to the `.mjs`: under the repo's
// `moduleResolution: "bundler"`, a `./settings-write.mjs` import from TS
// resolves to this declaration (TS maps `.mjs` → `.d.mts`). Note there is no
// `.d.ts` fallback for a `.mjs` source under bundler resolution — if this
// declaration is wrong the fix is a declaration fix (or renaming the source
// to `.mts`), not a `.d.ts`.
//
// The module itself is plain dependency-light ESM so the plain-.mjs
// launcher (bin/launcher-internal.mjs) can import it natively and the jiti-
// loaded TS extensions can import it with these types.

import type { AtomicWriteOptions } from "./atomic-write.mjs";
export type {
  AtomicWriteGuardPaths,
  AtomicWriteOptions,
} from "./atomic-write.mjs";

export interface SettingsLockOptions {
  /** proper-lockfile `stale` (ms). Default 30000. */
  staleMs?: number;
  /** Max ELOCKED retry attempts. Default 10. */
  maxRetries?: number;
  /** Delay between ELOCKED retries (ms). Default 20. */
  retryDelayMs?: number;
  /**
   * `updateSettingsFile` only: change the MALFORMED-SOURCE policy. By
   * default a malformed existing file fails the update (a user settings
   * file is never silently clobbered); with `repair: true` a malformed
   * source is repaired under the lock: complete records are salvaged from
   * the damaged JSON prefix where possible, otherwise the source is treated
   * as `{}`. The successful write restores valid JSON, reported through
   * `repaired`. Deliberate for machine state (e.g. the concurrency slot
   * file), never for user settings.
   */
  repair?: boolean;
}

/**
 * Acquire the shared settings lock (resource = the settings FILE PATH —
 * never the directory, so two files in the same dir can be locked
 * concurrently in-process — sidecar lockfile at `<settingsPath>.lock`,
 * realpath: false, explicit stale). `opts` tunes the retry budget (see
 * SettingsLockOptions).
 *
 * ASYNC retry loop on ELOCKED (no busy-wait); non-ELOCKED
 * errors and exhaustion reject — exhaustion names the lock path.
 *
 * proper-lockfile 4.x quirk: `lock(file, options)` resolves to the
 * release function — `const release = await acquireSettingsLock(p);
 * try { … } finally { await release(); }`. (An acquired async lock also
 * refreshes the sidecar lockfile's dir mtime on an unref'd timer until
 * released — harmless for process-lifetime and session writers.)
 *
 * `onCompromised` is a no-op: the library's default THROWS from that same
 * unref'd refresh timer — the ECOMPROMISED sibling of the in-process
 * registry-clobber crash (an uncaughtException that kills pi). It fires
 * when the sidecar vanishes while we hold the lock, which only happens
 * after a >`staleMs` event-loop stall (another process's reaper took it)
 * or a manual rm; cross-process exclusion is already best-effort at that
 * point, so the compromise is absorbed (refresh chain stops, release
 * stays clean) and the stale-reaper cleans up the dead-holder sidecar.
 */
export function acquireSettingsLock(
  settingsPath: string,
  opts?: SettingsLockOptions,
): Promise<() => void>;

/**
 * Atomically write `value` as pretty JSON to `path` (0o600 temp + rename,
 * O_EXCL | O_NOFOLLOW temp, parent dirs created). Synchronous; the caller
 * holds the lock for the surrounding read-modify-write. Re-exported from
 * atomic-write.mjs (the shared lock-free implementation, which also backs
 * the launcher's update-check cache writer).
 */
export function atomicWriteJson(
  path: string,
  value: unknown,
  options?: AtomicWriteOptions,
): void;

/**
 * Atomically write `text` verbatim to `path` (0o600 temp + rename,
 * O_EXCL | O_NOFOLLOW temp, parent dirs created). Sibling of atomicWriteJson
 * for plain-text artifacts (the pipeline phase-output sidecars): a reader
 * must never observe a torn half-write. Synchronous; throws on failure
 * (best-effort callers wrap in try/catch). Re-exported from atomic-write.mjs.
 */
export function atomicWriteText(
  path: string,
  text: string | Buffer,
  options?: AtomicWriteOptions,
): void;

export interface SettingsFileUpdateResult {
  ok: boolean;
  /** The settings path that was (or would have been) written. */
  path: string;
  /** One reconciled error message (malformed file, lock exhaustion, …). */
  error?: string;
  /** The written document (ok path only). */
  value?: Record<string, unknown>;
  /**
   * Set when a MALFORMED source was repaired under `opts.repair` — the
   * reason string; the write proceeded against the recovered object prefix
   * (or a fresh `{}` when no records could be salvaged).
   */
  repaired?: string;
}

/**
 * Read-modify-write a settings file under the shared lock. `mutate`
 * receives the parsed top-level JSON document and may modify it in place;
 * returning `false` from `mutate` skips the write (no-op update — the
 * file's mtime is left untouched) and still resolves `{ ok: true, … }`.
 * `mutate` may be ASYNC: the settle is awaited while the lock is held, so
 * a mutate that consults async state (e.g. the outbox reaper's
 * non-blocking recycled-pid probe) cannot race a second writer — the
 * read-modify-write stays atomic.
 * NEVER rejects: every failure is returned as `{ ok: false, path, error }`.
 */
export function updateSettingsFile(
  settingsPath: string,
  // The parsed top-level JSON document — ANY key may exist, so element
  // access is intentionally untyped; callers narrow the shape themselves
  // (concurrency.mjs re-narrows `slots`, etc.).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mutate: (doc: Record<string, any>) => void | false | Promise<void | false>,
  opts?: SettingsLockOptions,
): Promise<SettingsFileUpdateResult>;
