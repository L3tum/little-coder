// Settings-backed safe-prefix allowlist and bash_allow migration. The cache
// lives here (not in the factory) so every facade import sees one state.

import { join } from "node:path";
import {
  getAgentDir,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import {
  canonicalRepoKey,
  isProjectTrustedFailClosed,
} from "../_shared/project-trust.mjs";
import { fileFreshnessKey } from "../_shared/freshness.mjs";
import {
  allAllowPrefixes,
  parsePrefixDoc,
  parsePrefixScope,
  serializePrefixDoc,
  type SecurityPolicy,
} from "../_shared/security-policy.mjs";
import { updateSettingsFile } from "../_shared/settings-write.mjs";
import {
  isSafeDiagnosticCommand,
  isSafePrefixCommand,
} from "./command-patterns.ts";

// DELIBERATE TRADE-OFF (Security L1): a few entries are NOT strictly
// read-only — "git add "/"git commit " write the local repo (and "git commit" also fires .git/hooks/*, i.e. repo-controlled code), "flutter test"
// /"cargo test"/"pytest"/"dart run build_runner" EXECUTE test/build code authored in the repo, and the interpreter prefixes
// ("python3 ", "node ", …) run arbitrary scripts. They stay in the safe
// list on purpose: little-coder runs are already trusted to edit the repo
// and drive its toolchain, and the gate's job is to catch the rare
// high-blast-radius commands (rm -rf, force-pushes, package publishes,
// credential access) — not to re-prompt for every build or test. Removing
// an entry here is a UX-vs-blast-radius policy decision: make it knowingly.
//
// As of the 2026-08 external-boundary audit these prefixes are no longer
// blind on their ARGUMENTS: every prefix whose command is in
// PREFIX_ARG_SPECS (cat/grep/find/sed/awk/cp/mv/…, interpreters, tsc/jest)
// additionally passes the safePrefixBoundaryNote inspection before it may
// auto-run — paths outside the workspace, guarded-secret targets (.env,
// id_rsa, …) for reads, and write/exec flags all prompt. Concretely:
// `cat`/`head`/`ls`/`grep`/`rg`… no longer read /etc/passwd, ~/.ssh, or
// .env prompt-free; `find -delete`/-exec/-ok* and any unrecognized find
// verb bail (this list no longer silently pre-approves `find -delete`);
// `sed -i`/`-f` and e/r/w scripts bail (it can no longer edit .env,
// .git/config or ~/.bashrc prompt-free); `rg --pre=X` (arbitrary program
// execution!) bails; cp/mv/touch targets outside the workspace prompt.
// NO prefix needed REMOVING for this — each dangerous flag now bails
// per-segment instead, keeping the ordinary in-workspace use prompt-free.
// Escape hatches, in order of explicitness: an `allow` entry in
// little_coder.security.prefixes (user settings or /sandbox-session) or
// the dangerous_tool "For this Session" approval skips the inspection
// entirely (one explicit allow is one intent); /allow keeps working the
// same way it always did.
//
// `env` was REMOVED from this list (deliberately): unlike the enumerated
// entries, bare `env` wraps ANY command ("env curl …", "env npx …"), so it
// would evade the per-command restrictions (curl is restricted to
// -I/--head, npx to `npx skills`, …) — an arbitrary-command-execution
// bypass of the gate. `printenv` is also ask-gated: although it wraps no
// command, it can disclose provider API keys from the child environment.
const BUILTIN_SAFE_PREFIXES: readonly string[] = [
  // Read-only commands
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "echo",
  "printf",
  "date",
  "which",
  "type",
  "uname",
  "whoami",
  "id",
  // Git read-only
  "git log",
  "git status",
  "git diff",
  "git show",
  "git branch",
  "git remote",
  "git stash list",
  "git tag",
  "git blame",
  "git reflog",
  "git shortlog",
  "git describe",
  "git ls-files",
  "git ls-tree",
  "git cat-file",
  "git rev-parse",
  "git config --get",
  "git config --list",
  "git for-each-ref",
  "git name-rev",
  "git cherry",
  "git bisect log",
  "git worktree list",
  // Git write (staging / commits)
  "git add ",
  "git commit ",
  // Search / find. Read-only HERE (no -exec/-delete): find's destructive/
  // exec verbs (-delete, -exec*, -ok*, -fprint*) fail closed via
  // findSegmentNote, as does any verb the walker doesn't know.
  "find ",
  "grep ",
  // rg/ag/fd stay read-only: --pre (run an arbitrary filter program) and
  // fd's -x/--exec* bail in the boundary inspection.
  "rg ",
  "ag ",
  "fd ",
  // sed is "transform-only" in name only: `sed -i` performs in-place edits
  // and passes the label — historically accepted because in-place edits of
  // repo files are within the model's normal edit trust domain (see BUGS
  // F2). As of the 2026-08 boundary audit that acceptance NARROWED: -i /
  // --in-place (even on plain repo files), -f SCRIPTFILE, --follow-symlinks
  // and scripts containing e/r/w (arbitrary file I/O + program execution)
  // all bail to a prompt; reading through sed (`sed -n '1,50p' f`) stays
  // prompt-free. In-workspace guarded writes still defer to the security
  // layer's H1 block rather than a second prompt.
  "sed ",
  // Interpreters
  "python ",
  "python3 ",
  "node ",
  "ruby ",
  "perl ",
  // Flutter / Dart
  "flutter analyze",
  "flutter test",
  "dart run build_runner ",
  "flutter gen-l10n",
  // Test runners (diagnostic only)
  "pytest",
  "pytest ",
  "jest",
  "jest ",
  // Package managers
  "pip show",
  "pip list",
  "npm list",
  "npx skills",
  // Compilers
  "tsc",
  "tsc ",
  // Cargo
  "cargo metadata",
  "cargo build",
  "cargo build ",
  "cargo check",
  "cargo check ",
  "cargo test",
  "cargo test ",
  "cargo clippy",
  "cargo clippy ",
  "cargo fmt --check",
  "cargo fmt --check ",
  "cargo miri test",
  "cargo miri test ",
  // System info
  "df ",
  "du ",
  "free ",
  "top -bn",
  "ps ",
  "curl -I",
  "curl --head",
  // File inspection (read-only)
  "file ",
  "stat ",
  "sha256sum ",
  "md5sum ",
  "diff ",
  // Filesystem scaffolding
  "cp ",
  "mv ",
  "mkdir ",
  "touch ",
  // rmdir (removes only empty directories)
  "rmdir ",
  // Path utilities (read-only resolution)
  "basename ",
  "dirname ",
  "realpath ",
  "readlink ",
  // Text utilities (transform-only)
  // `awk ` is overlay-inspected by classifySegment → awkProgramUnsafe:
  // read-only programs pass, but system()/command pipes/coproc,
  // print/printf FILE-WRITE redirection (`print x > "f"`, `>>`), or a
  // program that is not inspectable (`awk -f file`, no program → stdin,
  // unknown flag) are treated as dangerous-scope. The inspection keeps
  // the offending construct visible to the approval prompt.
  "awk ",
  "cut ",
  "sort ",
  "uniq ",
  "tr ",
  "comm ",
];

export function parseExtraPrefixes(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trimStart())
    .map((s) => (s.length > 0 && s !== " ".repeat(s.length) ? s : ""))
    .filter((s) => s.length > 0);
}

/**
 * Sanitize a settings-file `little_coder.bash_allow` entry (array of raw
 * prefixes with the same semantics as LITTLE_CODER_BASH_ALLOW entries — a
 * trailing space is the word boundary, deliberately preserved).
 *
 * Keeps only string entries, trims LEADING whitespace (mirroring
 * parseExtraPrefixes' trimStart), drops empties. Never throws.
 */
export function sanitizeBashAllowEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const s = entry.trimStart();
    if (s.length > 0) out.push(s);
  }
  return out;
}

// Module state for the settings-file bash allowlist (lazy, per-session).
export interface BashAllowState {
  prefixes: string[];
  projectPrefixes: number;
  /** Repo-scoped prefixes from the user's global file (via /allow). */
  repoPrefixes: number;
  /** builtin + env + settings union, rebuilt once per (re)load — not per
   *  tool_call. */
  safePrefixes: string[];
  /** The actual project-scoped prefixes (for the one-time notice). */
  projectPrefixList: string[];
  /** The actual repo-scoped prefixes (for the one-time notice). */
  repoPrefixList: string[];
  notified: boolean;
  repoNotified: boolean;
  // Freshness keys (mtimeMs:size) for the mtime-gated trust recheck. Captured
  // at load; the hot path lstats these three files and only re-runs the (still
  // one-way) trust resolution when trust.json or the agent-dir settings.json
  // (the defaultProjectTrust source) changes. A project-settings change is
  // deliberately NOT reloaded here — see ensureBashAllowLoaded.
  trustMtimeKey: string | null;
  globalSettingsMtimeKey: string | null;
  projectSettingsMtimeKey: string | null;
}
// Per-repo cache: each entry is keyed on the canonical (realpath) repo path,
// so switching repos no longer drops the other repo's state or its one-time
// notice flags (the old single-slot state reset them). The map is deliberately
// unbounded — it is cleared on every session_start, so its size is bounded by
// the distinct repos visited in the current session (a handful, a few hundred
// bytes each); a bounded LRU would only evict notice flags for no real win.
// `bashAllowLoadedKey` tracks the last-active repo so the tool_call fast
// path reads one entry via currentBashAllow().
const bashAllowCache = new Map<string, BashAllowState>();
let bashAllowLoadedKey: string | null = null;

/** The last-active repo's cached state (null key → undefined). */
export function currentBashAllow(): BashAllowState | undefined {
  return bashAllowLoadedKey === null
    ? undefined
    : bashAllowCache.get(bashAllowLoadedKey);
}

// Test seams are kept in-module (consistent codebase pattern); see review descope note.
/** Cached repo keys in insertion order — for tests/inspection. */
export function _getBashAllowCacheKeysForTests(): string[] {
  return [...bashAllowCache.keys()];
}

/**
 * Render prefixes for a human-readable notice: quoted (so the word-boundary
 * trailing space is visible), first six, then a count of the rest.
 */
export function formatPrefixList(list: string[]): string {
  const head = list
    .slice(0, 6)
    .map((p) => `"${p}"`)
    .join(", ");
  const extra = list.length - 6;
  return extra > 0 ? `${head}, and ${extra} more` : head;
}

/**
 * Freshness keys for the three files that feed a cached entry's trust
 * decision. lstat only (one syscall each, no open/read): µs-scale, so the
 * hot path can check them every tool_call. The paths match EXACTLY what
 * resolveLittleCoderSettings / ProjectTrustStore read (same join() shapes),
 * so a key change means the resolver would see different bytes.
 *   trust            — $PI_CODING_AGENT_DIR/trust.json (explicit decisions)
 *   globalSettings   — $PI_CODING_AGENT_DIR/settings.json (defaultProjectTrust)
 *   projectSettings  — <cwd>/.pi/settings.json (the project's own bash_allow)
 * Each is null when the file is missing.
 */
function allowCacheFileKeys(cwd: string): {
  trust: string | null;
  globalSettings: string | null;
  projectSettings: string | null;
} {
  const agent = getAgentDir();
  return {
    trust: fileFreshnessKey(join(agent, "trust.json")),
    globalSettings: fileFreshnessKey(join(agent, "settings.json")),
    projectSettings: fileFreshnessKey(join(cwd, ".pi", "settings.json")),
  };
}

/**
 * Read little_coder.bash_allow from the settings files (global scope always;
 * project scope only when the project is trusted) and cache the result.
 * The global file's bash_allow may be an array (global prefixes) or a
 * per-repo map — the entry for the current repo's canonical path is honored
 * without trust gating, because it was written by an explicit user action
 * (/allow) in the user's own file, never by the repo itself.
 * Idempotent within a session per repo key; reset via clearBashAllowCache()
 * on session_start. Synchronous — the files are tiny.
 *
 * Per-document legacy fallback: a doc's allowlist is read from
 * `security.prefixes` when that doc has a usable security namespace,
 * else from the legacy `bash_allow` key — PER source, no process-global
 * sticky flag (the old flag dropped every allow once a transient
 * migration failure was later healed). One residual: an entry cached
 * BEFORE a failed migration write keeps its legacy entries for that repo
 * key until the next reload (session start, /allow, --reload) —
 * fail-safe direction (extra prompts, never a bypass), and the
 * `/security` status surfaces the pending legacy key.
 *
 * The cache is keyed on the canonical (realpath) repo path, matching pi's
 * `normalizeCwd` — symlink / trailing-spelling cwd drift no longer forces a
 * reload + flag reset (interacts with the one-time notice). The fast path pays one
 * `realpathSync` per `tool_call` (previously only on load): µs-scale,
 * accepted.
 *
 * Fast-path trust recheck (mtime-gated): while a cached entry has
 * project prefixes active, a revoked project trust must NOT keep auto-
 * approving shell commands. The hot path lstats three files (trust.json,
 * agent-dir settings.json, project settings.json — see allowCacheFileKeys)
 * and re-runs the (still one-way) resolution ONLY when trust.json or the
 * agent-dir settings.json (the defaultProjectTrust source) freshness key
 * changed; the entry is then rebuilt WITHOUT project prefixes if the
 * decision flipped to untrusted (repo-scoped /allow prefixes survive;
 * `notified: true` so the one-time project notice doesn't re-fire).
 * A project-settings mtime change is deliberately NOT reloaded here — one-
 * time notice stability plus the documented "mid-session edits apply next
 * session/reload" contract.
 * One-way: re-trusting mid-session does not restore project prefixes —
 * the next session_start, /allow, /deny, or --reload applies them (same as
 * any mid-session settings edit).
 */
export function ensureBashAllowLoaded(cwd: string): void {
  // Belt-and-braces migration guard: session_start normally awaits the
  // bash_allow → security.prefixes migration BEFORE this loader runs; if
  // it never fired (e.g. tests driving the loader directly), the first
  // call kicks the same migration once per process (fire-and-forget).
  kickBashAllowMigration(cwd);
  const key = canonicalRepoKey(cwd);
  const cached = bashAllowCache.get(key);
  if (cached) {
    // Make this the last-active repo (currentBashAllow() fast path).
    // No re-insert: the map is unbounded, key order is plain insertion
    // order, and the entry (with its one-time notice flags) is stable.
    bashAllowLoadedKey = key;
    if (cached.projectPrefixes > 0) {
      // mtime-gated recheck (refined): 3 lstats (µs) per tool_call
      // instead of a trust.json read + parse + ancestor walk + settings
      // re-read. Trust can change via TWO sources — trust.json AND
      // defaultProjectTrust in the agent-dir settings.json — so gate on both.
      // A project-settings mtime change is deliberately NOT reloaded (one-time
      // notice stability + the documented "mid-session edits apply next
      // session/reload" contract).
      const keys = allowCacheFileKeys(cwd);
      if (
        keys.trust !== cached.trustMtimeKey ||
        keys.globalSettings !== cached.globalSettingsMtimeKey
      ) {
        // Trust-decision inputs changed: re-run resolution — still ONE-WAY
        // (re-trust does not restore project prefixes; revocation below).
        const r = resolveLittleCoderSettings(cwd);
        if (!isProjectTrustedFailClosed(cwd, r.defaultProjectTrust)) {
          // Trust was revoked since this entry loaded: rebuild WITHOUT
          // project prefixes. Repo-scoped /allow prefixes are the user's own
          // explicit grants and survive; the project notice already fired
          // (or would be wrong now), so notified: true.
          const revoked = loadSettingsAllowPrefixes(cwd, key);
          const prefixes = [...revoked.globalPrefixes, ...revoked.repoPrefixes];
          bashAllowCache.set(key, {
            prefixes,
            projectPrefixes: 0,
            projectPrefixList: [],
            repoPrefixes: revoked.repoPrefixes.length,
            repoPrefixList: revoked.repoPrefixes,
            safePrefixes: getSafePrefixes(prefixes),
            notified: true,
            repoNotified: cached.repoNotified,
            trustMtimeKey: keys.trust,
            globalSettingsMtimeKey: keys.globalSettings,
            projectSettingsMtimeKey: keys.projectSettings,
          });
          return;
        }
      }
      // Store the refreshed keys so the next call compares against them.
      cached.trustMtimeKey = keys.trust;
      cached.globalSettingsMtimeKey = keys.globalSettings;
      cached.projectSettingsMtimeKey = keys.projectSettings;
    }
    return;
  }
  const { globalPrefixes, repoPrefixes, projectPrefixes } =
    loadSettingsAllowPrefixes(cwd, key);
  const prefixes = [...globalPrefixes, ...repoPrefixes, ...projectPrefixes];
  // Capture the freshness keys at load so the hot path's first recheck
  // compares against the state that produced this entry.
  const fileKeys = allowCacheFileKeys(cwd);
  const entry: BashAllowState = {
    prefixes,
    projectPrefixes: projectPrefixes.length,
    projectPrefixList: projectPrefixes,
    repoPrefixes: repoPrefixes.length,
    repoPrefixList: repoPrefixes,
    safePrefixes: getSafePrefixes(prefixes), // builtins + env + settings, once
    notified: false,
    repoNotified: false,
    trustMtimeKey: fileKeys.trust,
    globalSettingsMtimeKey: fileKeys.globalSettings,
    projectSettingsMtimeKey: fileKeys.projectSettings,
  };
  bashAllowCache.set(key, entry);
  bashAllowLoadedKey = key;
}

/** Reset the allowlist state (call on session_start). */
export function clearBashAllowCache(): void {
  bashAllowCache.clear();
  bashAllowLoadedKey = null;
}

/** Currently loaded settings-file prefixes (for tests / inspection). */
export function _getLoadedBashAllowPrefixesForTests(): string[] {
  return currentBashAllow()?.prefixes ?? [];
}

/** Count of repo-scoped prefixes (user file, via /allow) in the loaded state. */
export function _getLoadedBashAllowRepoPrefixCountForTests(): number {
  return currentBashAllow()?.repoPrefixes ?? 0;
}

/** The loaded safe-prefix union (builtins + env + settings) — rebuilt once
 *  per (re)load, not per tool_call (for tests / inspection). */
export function _getLoadedSafePrefixesForTests(): string[] {
  return currentBashAllow()?.safePrefixes ?? [];
}

/**
 * Builtin + env-var + settings-file prefixes (pure union — purely additive).
 * `settingsExtra` defaults to [] so exported signatures and existing tests
 * are untouched; the tool_call handler passes the loaded settings prefixes.
 */
export function getSafePrefixes(
  settingsExtra: readonly string[] = [],
): string[] {
  return [
    ...BUILTIN_SAFE_PREFIXES,
    ...parseExtraPrefixes(process.env.LITTLE_CODER_BASH_ALLOW),
    ...settingsExtra,
  ];
}

// ── per-repo bash allowlists (/allow and /deny) ─────────────────────────────
// The user's GLOBAL settings file may hold a per-repo allowlist so that
// "allow this command for THIS repo" is (a) an explicit user action and (b)
// stored outside the repo itself — a repo's own .pi/settings.json can never
// widen its own shell allowlist without project trust, and /allow must not
// depend on that (nor commit anything into the working tree).
//
// little_coder.bash_allow is polymorphic:
//   string[]                      → global prefixes (hand-written form —
//                                   the natural shape for editing the file
//                                   by hand)
//   Record<string, string[]>      → per-repo map; keys are absolute repo
//                                   paths, and the reserved key "global"
//                                   holds global prefixes.

/** Reserved map key for global (all-repo) prefixes in the object form. */
export const BASH_ALLOW_GLOBAL_KEY = "global";

export interface BashAllowParsed {
  /** Global prefixes (array form, or the "global" key of the object form). */
  global: string[];
  /** Per-repo prefixes keyed by absolute repo path. */
  repos: Map<string, string[]>;
}

/** Parse a polymorphic `little_coder.bash_allow` value. Never throws; any
 *  malformed part is simply dropped (same posture as sanitizeBashAllowEntries). */
export function parseBashAllow(value: unknown): BashAllowParsed {
  const repos = new Map<string, string[]>();
  let global: string[] = [];
  if (Array.isArray(value)) {
    global = sanitizeBashAllowEntries(value);
  } else if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const entries = sanitizeBashAllowEntries(val);
      if (entries.length === 0) continue;
      if (key === BASH_ALLOW_GLOBAL_KEY) {
        global = global.concat(entries);
      } else {
        repos.set(key, (repos.get(key) ?? []).concat(entries));
      }
    }
  }
  return { global, repos };
}

/**
 * Rebuild a `bash_allow` value from its parsed form. Stays an ARRAY when
 * there are no per-repo entries (keeps the file clean and backward
 * compatible); becomes an object (with a "global" key only when non-empty)
 * once any repo has entries.
 */
export function buildBashAllow(
  parsed: BashAllowParsed,
): string[] | Record<string, string[]> {
  if (parsed.repos.size === 0) return parsed.global;
  const obj: Record<string, string[]> = {};
  if (parsed.global.length > 0) obj[BASH_ALLOW_GLOBAL_KEY] = parsed.global;
  for (const [key, list] of parsed.repos) {
    if (list.length > 0) obj[key] = list;
  }
  return obj;
}

// ── bash_allow → security.prefixes migration ─────────────────────────────
// little_coder.bash_allow is RETIRED in favor of little_coder.security
// .prefixes (same polymorphic shape, plus per-prefix deny/ask policies the
// old allowlist key could not express). A one-time STARTUP migration moves
// the value VERBATIM under the new key (arrays stay arrays and read as
// all-allow; the "global"/repo-key object structure is unchanged), so a
// migrated file behaves exactly as before. The user's GLOBAL file is
// always migrated; a repo's own .pi/settings.json is migrated ONLY when
// the project is trusted (an untrusted file stays byte-identical). Both
// writes go through the shared locked/atomic writer.
//
// Which key a document READS from is decided PER DOCUMENT, not by a
// process-global flag: a document serves security.prefixes only when it
// actually has a usable little_coder.security.prefixes value
// (settingsPrefixesActive below); a document whose migration write failed
// (or that never needed migrating) keeps serving the legacy bash_allow
// key. So a transient migration failure never silently DROPS the user's
// existing allows, and a later successful retry heals the read without
// any sticky state. bashAllowLegacyFallback (below) is NOT a read switch
// anymore — it only arms the one-time user notice for a failed write.
// Idempotent: with no bash_allow key present the operation is a no-op and
// a second startup does nothing.

/** The `little_coder.security` object of a settings namespace, or undefined. */
function securityNamespaceOf(
  namespace: unknown,
): Record<string, unknown> | undefined {
  if (!namespace || typeof namespace !== "object" || Array.isArray(namespace))
    return undefined;
  const sec = (namespace as Record<string, unknown>).security;
  return sec && typeof sec === "object" && !Array.isArray(sec)
    ? (sec as Record<string, unknown>)
    : undefined;
}

/** Merge two parsed prefix scopes; EXISTING wins on a conflicting key. */
function mergePrefixScopeMaps(
  existing: Map<string, SecurityPolicy> | null | undefined,
  incoming: Map<string, SecurityPolicy> | null | undefined,
): Map<string, SecurityPolicy> {
  const out = new Map<string, SecurityPolicy>();
  if (incoming) for (const [k, v] of incoming) out.set(k, v);
  if (existing) for (const [k, v] of existing) out.set(k, v);
  return out;
}

/**
 * Move `bash_allow` → `security.prefixes` inside one settings namespace
 * (verbatim value move; if both keys are present the values merge with
 * the existing entries winning on conflict). Returns true when the
 * namespace was changed. A bash_allow value that fails to parse (e.g. a
 * bare string) is left in place — both loaders ignore it — and a
 * non-object `security` value blocks the move (it would be destroyed).
 */
function moveBashAllowKey(ns: Record<string, unknown>): boolean {
  if (ns.bash_allow === undefined) return false;
  const incoming = parsePrefixDoc(ns.bash_allow);
  if (!incoming) return false; // unparseable garbage — leave it, it's inert
  const secRaw = ns.security;
  if (
    secRaw !== undefined &&
    (!secRaw || typeof secRaw !== "object" || Array.isArray(secRaw))
  )
    return false; // a non-object `security` value would be destroyed
  const sec: Record<string, unknown> =
    secRaw && typeof secRaw === "object" && !Array.isArray(secRaw)
      ? (secRaw as Record<string, unknown>)
      : {};
  const existing = parsePrefixDoc(sec.prefixes) ?? {
    global: null,
    repos: null,
  };
  const mergedGlobal = mergePrefixScopeMaps(existing.global, incoming.global);
  const mergedRepos = new Map<string, Map<string, SecurityPolicy>>();
  for (const k of new Set([
    ...(existing.repos?.keys() ?? []),
    ...(incoming.repos?.keys() ?? []),
  ]))
    mergedRepos.set(
      k,
      mergePrefixScopeMaps(existing.repos?.get(k), incoming.repos?.get(k)),
    );
  delete ns.bash_allow;
  sec.prefixes = serializePrefixDoc({
    global: mergedGlobal,
    repos: mergedRepos,
  });
  if (!secRaw || typeof secRaw !== "object" || Array.isArray(secRaw))
    ns.security = sec;
  return true;
}

let bashAllowLegacyFallback = false;
let bashAllowMigrationFailedNotified = false;
let bashAllowMigrationKicked = false;
// The kicked (fire-and-forget) migration with its rejection already
// swallowed — RETAINED, not dropped, so the completion is awaitable (see
// _whenBashAllowMigrationSettledForTests). Nothing awaits it in production;
// the kick stays fire-and-forget for users.
let bashAllowMigrationInflight: Promise<void> | null = null;

/**
 * Per-document read switch (see the migration block comment): a settings
 * namespace serves its allow prefixes from `security.prefixes` ONLY when
 * it has a usable `little_coder.security.prefixes` value; otherwise the
 * legacy `bash_allow` key is still authoritative for THAT document. This
 * is what keeps a failed (or still-pending) migration write from dropping
 * allows, and it heals automatically once a retry moves the key — no
 * process-global fallback state on the read path.
 */
function settingsPrefixesActive(namespace: unknown): boolean {
  return parsePrefixDoc(securityNamespaceOf(namespace)?.prefixes) !== null;
}

/** Test seam: a migration write failed and the one-time fallback notice
 *  is armed (it no longer controls which key the readers use — see
 *  settingsPrefixesActive). */
export function _getBashAllowLegacyFallbackForTests(): boolean {
  return bashAllowLegacyFallback;
}

/** Test seam: reset the migration state (fallback flag + kick guard). */
export function _resetBashAllowMigrationStateForTests(): void {
  bashAllowLegacyFallback = false;
  bashAllowMigrationFailedNotified = false;
  bashAllowMigrationKicked = false;
  bashAllowMigrationInflight = null;
}

/**
 * Test seam: resolves when the fire-and-forget migration kicked by
 * ensureBashAllowLoaded has SETTLED (rejection already swallowed inside the
 * kick, so this never rejects). Resolves immediately when no kick happened
 * (or after a state reset). This is the real completion signal — migration
 * tests await it instead of polling the settings file on wall-clock, which
 * flakes under full-suite CPU load. Convention: the same `_…ForTests()`
 * seam family as _resetBashAllowMigrationStateForTests() here (and
 * __get…()/__resetForTests in _shared/subprocess.ts).
 */
export function _whenBashAllowMigrationSettledForTests(): Promise<void> {
  return bashAllowMigrationInflight ?? Promise.resolve();
}

/**
 * The one-time startup migration (see the block comment above). Exported
 * for tests; session_start awaits it before the allowlist cache loads,
 * and ensureBashAllowLoaded lazily kicks it (fire-and-forget) in case
 * session_start never fired.
 */
export async function migrateBashAllowToSecurityPrefixes(
  cwd: string,
): Promise<{ migrated: string[]; failed: string[] }> {
  const migrated: string[] = [];
  const failed: string[] = [];
  // One settings read for BOTH source checks: the global write below only
  // touches the agent-dir file, so the project-scope view stays accurate
  // until the (second) project write, which is gated on it.
  const r = resolveLittleCoderSettings(cwd);
  // 1. the user's GLOBAL settings file — always migrated.
  try {
    if (r.global?.bash_allow !== undefined) {
      let mutated = false;
      const result = await updateGlobalSettings((doc) => {
        const nsRaw = doc.little_coder;
        if (!nsRaw || typeof nsRaw !== "object" || Array.isArray(nsRaw)) return;
        mutated = moveBashAllowKey(nsRaw as Record<string, unknown>);
      });
      if (!result.ok) throw new Error(result.error ?? "settings write failed");
      if (mutated) migrated.push("global");
    }
  } catch {
    failed.push("global");
    bashAllowLegacyFallback = true;
  }
  // 2. the repo's own .pi/settings.json — ONLY when the project is trusted
  // (an untrusted file stays byte-identical).
  try {
    if (
      isProjectTrustedFailClosed(cwd, r.defaultProjectTrust) &&
      r.project?.bash_allow !== undefined
    ) {
      let mutated = false;
      const result = await updateSettingsFile(
        join(cwd, ".pi", "settings.json"),
        (doc) => {
          const nsRaw = doc.little_coder;
          if (!nsRaw || typeof nsRaw !== "object" || Array.isArray(nsRaw))
            return;
          mutated = moveBashAllowKey(nsRaw as Record<string, unknown>);
        },
      );
      if (!result.ok) throw new Error(result.error ?? "settings write failed");
      if (mutated) migrated.push("project");
    }
  } catch {
    failed.push("project");
    bashAllowLegacyFallback = true;
  }
  // Fully successful run: every document we touched (or that had nothing
  // to migrate) now serves security.prefixes, so the fallback notice
  // state is lifted. A partial failure keeps the flag — the failed
  // document still serves its legacy key (read path is per-document, see
  // settingsPrefixesActive), and the notice explains it.
  if (failed.length === 0) bashAllowLegacyFallback = false;
  return { migrated, failed };
}

/**
 * Lazy migration guard: once per process, fire-and-forget. A cache entry
 * built before the migration lands is stricter (allows not yet visible —
 * never a bypass); the next session/reload picks the migrated entries up.
 */
function kickBashAllowMigration(cwd: string): void {
  if (bashAllowMigrationKicked) return;
  bashAllowMigrationKicked = true;
  // Same fire-and-forget semantics as before (rejection swallowed here; the
  // fail-safe fallback flag is set inside the migration itself), but the
  // promise is RETAINED so completion is observable/awaitable —
  // _whenBashAllowMigrationSettledForTests(), and any future caller.
  bashAllowMigrationInflight = migrateBashAllowToSecurityPrefixes(cwd).then(
    () => undefined,
    () => {
      /* the fail-safe fallback flag is set inside the migration itself */
    },
  );
}

/**
 * Read the settings-file allow prefixes (global + current-repo + trusted
 * project scope). Each document is read from its OWN active key (per-
 * document settingsPrefixesActive: security.prefixes when the document
 * has a usable value, else the legacy bash_allow key) — see the migration
 * block comment. Project-scope entries come from a repo's own settings
 * file (the only untrusted-content path), so they keep the word-boundary
 * normalization ("make" → "make ": allows `make …`, not `makefoo`);
 * global-file and env entries are the user's own values and keep their
 * exact form.
 */
function loadSettingsAllowPrefixes(
  cwd: string,
  key: string,
): {
  globalPrefixes: string[];
  repoPrefixes: string[];
  projectPrefixes: string[];
} {
  const r = resolveLittleCoderSettings(cwd);
  let globalPrefixes: string[];
  let repoPrefixes: string[];
  if (settingsPrefixesActive(r.global)) {
    const doc = parsePrefixDoc(securityNamespaceOf(r.global)?.prefixes);
    globalPrefixes = allAllowPrefixes(doc?.global ?? null);
    repoPrefixes = allAllowPrefixes(doc?.repos?.get(key) ?? null);
  } else {
    const legacy = parseBashAllow(r.global?.bash_allow);
    globalPrefixes = legacy.global;
    repoPrefixes = legacy.repos.get(key) ?? [];
  }
  let projectPrefixes: string[] = [];
  if (isProjectTrustedFailClosed(cwd, r.defaultProjectTrust)) {
    if (settingsPrefixesActive(r.project)) {
      projectPrefixes = allAllowPrefixes(
        parsePrefixScope(securityNamespaceOf(r.project)?.prefixes),
      ).map((p) => (p.endsWith(" ") ? p : `${p} `));
    } else {
      const raw = r.project?.bash_allow;
      if (raw !== undefined) {
        projectPrefixes = sanitizeBashAllowEntries(raw).map((p) =>
          p.endsWith(" ") ? p : `${p} `,
        );
      }
    }
  }
  return { globalPrefixes, repoPrefixes, projectPrefixes };
}

// Bash word separators are space, tab, and newline. Other Unicode/ASCII
// whitespace (notably CR, FF, and VT) can be literal word content.
function isShellWordWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n";
}

// Remove only outer shell whitespace. Whitespace inside quotes and escaped
// whitespace are part of a word and must survive normalization.
function trimShellOuterWhitespace(raw: string): string {
  const input = raw.replace(/^[ \t\n]+/, "");
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let escaped = false;
  let significantEnd = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      significantEnd = i + 1;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      significantEnd = i + 1;
      if (ch === "\\" && (ansiC || quote === '"')) {
        if (i + 1 < input.length) significantEnd = ++i + 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        ansiC = false;
      }
      continue;
    }
    if (ch === "\\") {
      significantEnd = i + 1;
      escaped = true;
      continue;
    }
    if (ch === "$" && input[i + 1] === "'") {
      quote = "'";
      ansiC = true;
      significantEnd = i + 2;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      significantEnd = i + 1;
      continue;
    }
    if (!isShellWordWhitespace(ch)) significantEnd = i + 1;
  }
  return input.slice(0, significantEnd);
}

// Collapse separators between shell words, never whitespace inside quotes or
// escaped whitespace. This keeps distinct commands such as 'a  b' and 'a b'
// distinct in a saved whole-command approval.
function collapseShellWhitespace(raw: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let escaped = false;
  let separator = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      out += ch;
      escaped = false;
      separator = false;
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && (ansiC || quote === '"')) {
        if (i + 1 < raw.length) out += raw[++i];
        separator = false;
        continue;
      }
      if (ch === quote) {
        quote = null;
        ansiC = false;
      }
      separator = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      separator = false;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      out += "$'";
      quote = "'";
      ansiC = true;
      i++;
      separator = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      separator = false;
      continue;
    }
    if (isShellWordWhitespace(ch)) {
      if (!separator) out += " ";
      separator = true;
      continue;
    }
    out += ch;
    separator = false;
  }
  return out;
}

/** True when the first quote closes at the end of the complete string. */
function hasSurroundingQuotePair(raw: string): boolean {
  const quote = raw[0];
  if (quote !== "'" && quote !== '"') return false;
  let escaped = false;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (ch === quote) return i === raw.length - 1;
  }
  return false;
}

/** Shell structure that would change meaning if surrounding quotes were
 *  removed. Quotes inside the candidate are honored, including ANSI-C quotes. */
function hasUnquotedShellStructure(raw: string): boolean {
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (ch === "\\" && (ansiC || quote === '"')) {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        ansiC = false;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      quote = "'";
      ansiC = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/[;&|&()<>\n\r`]/.test(ch)) return true;
  }
  return false;
}

// Strip exactly ONE pair of matching surrounding quotes (after whitespace
// collapse): `/allow "make test"` stores `make test `, not `"make test" `
// (the latter would never match — quotes are consumed as quoting chars by
// the segment scanner). Do not strip a quoted compound/redirected string:
// doing so would turn one quoted word into a different shell command.
function normalizeAllowPrefixDetail(raw: string): {
  prefix: string;
  quotesStripped: boolean;
} {
  let s = collapseShellWhitespace(trimShellOuterWhitespace(raw));
  let quotesStripped = false;
  if (hasSurroundingQuotePair(s)) {
    const inner = s.slice(1, -1);
    if (!hasUnquotedShellStructure(inner)) {
      s = collapseShellWhitespace(trimShellOuterWhitespace(inner));
      quotesStripped = true;
    }
  }
  const prefix = s.endsWith(" ") ? s : `${s} `;
  return { prefix, quotesStripped };
}

/** Normalize user input from /allow into a stored prefix: trim, collapse
 *  internal whitespace, strip one pair of surrounding quotes, and force a
 *  trailing space so the word-boundary convention holds ("make" → "make ",
 *  which allows `make …` but not `makefoo`). */
export function normalizeAllowPrefix(raw: string): string {
  return normalizeAllowPrefixDetail(raw).prefix;
}

/** Split on unquoted whitespace while retaining quote and escape spelling. */
function splitShellWords(raw: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && (ansiC || quote === '"')) {
        if (i + 1 < raw.length) current += raw[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        ansiC = false;
      }
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      current += "$'";
      quote = "'";
      ansiC = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (isShellWordWhitespace(ch)) {
      if (current) words.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) words.push(current);
  return words;
}

/** Split a /allow|/deny argument string into the raw command and the
 *  --global flag. A standalone, unquoted `--global` token selects the global
 *  scope. Quoted and escaped whitespace remain lossless for downstream
 *  normalization. */
export function splitGlobalFlag(args: string | undefined): {
  command: string;
  global: boolean;
} {
  let global = false;
  const parts: string[] = [];
  for (const token of splitShellWords(args ?? "")) {
    if (token === "--global") global = true;
    else parts.push(token);
  }
  return { command: parts.join(" "), global };
}

/** After a /deny, explain why the prefix might STILL be allowed (a higher
 *  source keeps contributing it to the pure union): builtins, a trusted
 *  project's own settings, the env var, or the user's global allow list.
 *  Returns null when nothing else covers it. */
export function describeStillAllowed(
  prefix: string,
  cwd: string,
): string | null {
  // The built-in diagnostic whitelist (npm typecheck/lint/test, npx tsc
  // --noEmit, npx vitest, … — including `&&`-chained diagnostic commands)
  // keeps the command allowed no matter what settings say, so it is the
  // FIRST check: single diagnostics would be reported as "built-in safe
  // prefixes" via isSafePrefixCommand anyway, but only the chain-aware
  // isSafeDiagnosticCommand sees e.g. "git status && git diff".
  if (isSafeDiagnosticCommand(prefix))
    return "the built-in diagnostic whitelist";
  if (isSafePrefixCommand(prefix, BUILTIN_SAFE_PREFIXES))
    return "the built-in safe prefixes";
  const r = resolveLittleCoderSettings(cwd);
  if (isProjectTrustedFailClosed(cwd, r.defaultProjectTrust)) {
    // Per-document active key (see settingsPrefixesActive): a project
    // file that never migrated still serves its legacy bash_allow key.
    const projectPrefixes = settingsPrefixesActive(r.project)
      ? allAllowPrefixes(
          parsePrefixScope(securityNamespaceOf(r.project)?.prefixes),
        )
      : sanitizeBashAllowEntries(r.project?.bash_allow);
    if (isSafePrefixCommand(prefix, projectPrefixes))
      return "the project's .pi/settings.json (project is trusted)";
  }
  if (
    isSafePrefixCommand(
      prefix,
      parseExtraPrefixes(process.env.LITTLE_CODER_BASH_ALLOW),
    )
  ) {
    return "LITTLE_CODER_BASH_ALLOW";
  }
  const globalAllow: string[] = settingsPrefixesActive(r.global)
    ? allAllowPrefixes(
        parsePrefixDoc(securityNamespaceOf(r.global)?.prefixes)?.global ?? null,
      )
    : parseBashAllow(r.global?.bash_allow).global;
  if (isSafePrefixCommand(prefix, globalAllow)) {
    return "your global security.prefixes list";
  }
  return null;
}

export interface BashAllowOpResult {
  ok: boolean;
  error?: string;
  path?: string;
  /** The stored prefix (word-boundary normalized). */
  prefix: string;
  /** The repo key the change applied to. */
  repoKey: string;
  /** /allow: true when the prefix was actually added. */
  added: boolean;
  /** /deny: true when the prefix was actually removed. */
  removed: boolean;
  /** /deny only: why the command may still be allowed, if anything. */
  stillAllowedVia: string | null;
  /** /allow only: true when a pair of surrounding quotes was stripped from
   *  the user input (the stored value differs from what was typed). */
  quotesStripped: boolean;
}

async function applyBashAllowOp(
  rawCommand: string,
  cwd: string,
  mode: "allow" | "deny",
  global = false,
): Promise<BashAllowOpResult> {
  const base: BashAllowOpResult = {
    ok: false,
    prefix: "",
    repoKey: "",
    added: false,
    removed: false,
    stillAllowedVia: null,
    quotesStripped: false,
  };
  const raw = rawCommand.trim();
  if (!raw) return { ...base, error: "empty" };
  const { prefix, quotesStripped } = normalizeAllowPrefixDetail(raw);
  // `/allow ""` (or `''`): non-empty raw input that normalizes to nothing —
  // same "no command given" error as the raw-empty path, nothing written.
  if (prefix.trim() === "") return { ...base, error: "empty" };
  const repoKey = canonicalRepoKey(cwd);
  // The result's repoKey names the scope the change applied to: the canonical
  // repo path for repo-scoped ops, "global" for --global ops.
  base.repoKey = global ? BASH_ALLOW_GLOBAL_KEY : repoKey;
  // added/removed are reported ONLY on the success path: the mutate callback
  // below runs BEFORE the atomic write, so a write failure must not claim
  // the entry was added/removed.
  let added = false;
  let removed = false;
  const result = await updateGlobalSettings((doc) => {
    const nsRaw = doc.little_coder;
    const ns =
      nsRaw && typeof nsRaw === "object" && !Array.isArray(nsRaw)
        ? (nsRaw as Record<string, unknown>)
        : {};
    // little_coder.security.prefixes (the post-migration home of
    // bash_allow): /allow and /deny keep their exact behavior — they add
    // / remove the prefix with policy "allow" — and the value keeps the
    // same polymorphic shape (array collapses, repo-key object form).
    const sec = securityNamespaceOf(ns);
    const docParsed = parsePrefixDoc(sec?.prefixes) ?? {
      global: null,
      repos: null,
    };
    const globalMap = new Map<string, SecurityPolicy>();
    if (docParsed.global)
      for (const [k, v] of docParsed.global) globalMap.set(k, v);
    const reposMap = new Map<string, Map<string, SecurityPolicy>>();
    if (docParsed.repos)
      for (const [k, v] of docParsed.repos) reposMap.set(k, v);
    if (global) {
      // Global scope: the shared "global" key, honored in every repo and never
      // trust-gated (it lives in the user's own settings file). An emptied
      // global list collapses back to array form via serializePrefixDoc.
      if (mode === "allow") {
        if (globalMap.get(prefix) !== "allow") {
          globalMap.set(prefix, "allow");
          added = true;
        }
      } else {
        if (globalMap.delete(prefix)) removed = true;
      }
    } else {
      const list = reposMap.get(repoKey) ?? new Map<string, SecurityPolicy>();
      if (mode === "allow") {
        if (list.get(prefix) !== "allow") {
          list.set(prefix, "allow");
          added = true;
        }
      } else {
        if (list.delete(prefix)) removed = true;
      }
      // Delete (rather than store an empty map) so an emptied repo falls
      // out of the doc and serializePrefixDoc can collapse back to array
      // form. (allow always leaves size ≥ 1; deny may empty it.)
      if (list.size > 0) reposMap.set(repoKey, list);
      else reposMap.delete(repoKey);
    }
    // No-op update (allowing an already-allowed / denying an already-absent
    // prefix): skip the write so the settings file's mtime is left
    // untouched — a redundant /allow must not bump the freshness key that
    // gates the trust recheck, nor drag other writers' state into a rewrite.
    if (!added && !removed) return false;
    if (sec)
      sec.prefixes = serializePrefixDoc({ global: globalMap, repos: reposMap });
    else
      ns.security = {
        prefixes: serializePrefixDoc({ global: globalMap, repos: reposMap }),
      };
    doc.little_coder = ns;
  });
  if (!result.ok) return { ...base, error: result.error, prefix };
  base.added = added;
  base.removed = removed;
  // Refresh the in-session caches so the change takes effect immediately.
  // Capture the last-active repo's notice flags, drop every cached repo
  // (so the change becomes visible from EVERY repo key, lazily, on next
  // touch), reload the current repo, then restore the flags on the rebuilt
  // entry — a /allow must not re-fire the one-time notices.
  const prev = currentBashAllow();
  const notified = prev?.notified ?? false;
  const repoNotified = prev?.repoNotified ?? false;
  clearBashAllowCache();
  ensureBashAllowLoaded(cwd); // resolveLittleCoderSettings re-reads the file
  const rebuilt = currentBashAllow();
  if (rebuilt) {
    rebuilt.notified = notified; // freshly written by updateGlobalSettings
    rebuilt.repoNotified = repoNotified;
  }
  const stillAllowedVia =
    mode === "deny" ? describeStillAllowed(prefix, cwd) : null;
  return {
    ...base, // base.repoKey is the scope ("global" or the repo path)
    ok: true,
    path: result.path,
    prefix,
    stillAllowedVia,
    quotesStripped,
  };
}

/** `/allow <command>`: add a word-boundary prefix to the current repo's
 *  allowlist in the user's global settings file (effective immediately).
 *  With `global = true`, writes to the shared "global" key instead of the
 *  current repo's key — honored in every repo, never trust-gated (it lives
 *  in the user's own settings file). Async — the shared settings writer's
 *  lock is async. */
export function allowBashPrefix(
  rawCommand: string,
  cwd: string,
  global = false,
): Promise<BashAllowOpResult> {
  return applyBashAllowOp(rawCommand, cwd, "allow", global);
}

/** `/deny <command>`: remove a prefix from the current repo's allowlist
 *  (or, with `global = true`, from the shared "global" key). Built-ins /
 *  env / other-scope entries cannot be removed — `stillAllowedVia` reports
 *  what keeps the command allowed, if anything. Async. */
export function denyBashPrefix(
  rawCommand: string,
  cwd: string,
  global = false,
): Promise<BashAllowOpResult> {
  return applyBashAllowOp(rawCommand, cwd, "deny", global);
}

// Atomically consume the one-time legacy-migration notice state. The factory
// owns the notification itself; the allowlist owns the mutable state so a
// reset/test seam and all readers continue to share the same instance.
export function consumeBashAllowMigrationFallbackNotice(): boolean {
  if (!bashAllowLegacyFallback || bashAllowMigrationFailedNotified)
    return false;
  bashAllowMigrationFailedNotified = true;
  return true;
}
