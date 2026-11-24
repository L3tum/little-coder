import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createLocalBashOperations,
  DEFAULT_MAX_LINES,
  formatSize,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  resolve,
  normalize,
  relative,
  isAbsolute,
  join,
  basename,
  dirname,
  delimiter,
} from "node:path";
import { homedir, tmpdir } from "node:os";
import { Type } from "@sinclair/typebox";
// The attention cue (terminal bell + optional audio) — the SAME mechanism
// that rings for ask_user; used by the sandbox 'ask' policy prompt so a
// 'Dangerous Command, Execute?' prompt gets the same bell as ask_user.
import { playCue, readAudioCluesSettings } from "../audio-clues/index.ts";
// Reuse the bash tool's configured inline-output byte limit (little-coder
// .bash_max_output_bytes), its bounded streaming accumulator and its
// default limit, so dangerous_tool output is bounded and truncates exactly
// like the bash tool's.
import {
  BASH_MAX_BYTES_DEFAULT,
  OutputAccumulator,
  type OutputSnapshot,
  resolveBashMaxBytes,
} from "../bash-cwd/index.ts";
import { normalizeWritePath } from "../_shared/normalize-write-path.ts";
import { getToolPath } from "../_shared/get-tool-path.ts";
import {
  getAgentDir,
  pkgSettingsRoot,
  readShellSettings,
  resolveLittleCoderSettings,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
// Shared pi-faithful trust matrix (no pi runtime import — see the module
// doc there). canonicalRepoKey is re-exported for existing importers/tests.
import {
  canonicalRepoKey,
  isProjectTrustedFailClosed,
} from "../_shared/project-trust.mjs";
// mtime-gated trust recheck: cheap lstat freshness keys (see freshness.mjs).
import { fileFreshnessKey } from "../_shared/freshness.mjs";
// Per-process human-wait marker (shared with the tool-timeout and
// concurrency extensions): the gate prompt and the dangerous_tool
// confirmation mark the in-flight call as "blocked on a human" for the
// duration of the prompt, so limits stop counting against it.
import { beginHumanWait, endHumanWait } from "../_shared/human-wait.mjs";
// Shared security-policy resolution (little_coder.security.*): the
// per-prefix policies folded into the gate classification, and
// little_coder.security.prefixes — the post-migration home of
// little_coder.bash_allow (see the migration block below).
import {
  allAllowPrefixes,
  effectivePrefixPolicyForSources,
  loadSecurityViews,
  parsePrefixDoc,
  parsePrefixScope,
  parseSecurityPolicy,
  serializePrefixDoc,
  type PrefixPolicyResult,
  type SecurityPolicy,
} from "../_shared/security-policy.mjs";
// Per-session security state: the (file-backed) sandbox session overrides
// and the gate-approval marker the security extension consumes.
import {
  clearSecuritySessionOverrides,
  markGateApproval,
  readSecuritySessionOverrides,
  sweepSecurityApprovalDir,
  writeSecuritySessionOverrides,
} from "../_shared/security-session.mjs";
// Locked/atomic settings writer for the PROJECT-file bash_allow migration
// (the global file goes through updateGlobalSettings above).
import { updateSettingsFile } from "../_shared/settings-write.mjs";
// Re-exported for existing importers/tests (permission.test.ts imports
// canonicalRepoKey from ./index.ts).
export { canonicalRepoKey, isProjectTrustedFailClosed };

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
// `env` was REMOVED from this list (deliberately): unlike the enumerated
// entries, bare `env` wraps ANY command ("env curl …", "env npx …"), so it
// would evade the per-command restrictions (curl is restricted to
// -I/--head, npx to `npx skills`, …) — an arbitrary-command-execution
// bypass of the gate. `printenv` (read-only, wraps nothing) stays.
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
  "printenv",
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
  // Search / find
  "find ",
  "grep ",
  "rg ",
  "ag ",
  "fd ",
  // sed is "transform-only" in name only: `sed -i` performs in-place edits
  // and passes the label — accepted because in-place edits of repo files
  // are within the model's normal edit trust domain (see BUGS F2).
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

export type ExternalFilePolicy = "deny" | "ask" | "accept";

interface WorkspaceBoundaryConfig {
  externalFilePolicy: ExternalFilePolicy;
}

interface ExternalAccessRequest {
  summary: string;
}

// Lazy (computed per call): getAgentDir() reads $PI_CODING_AGENT_DIR at call
// time, so tests can point the config at a hermetic agent dir.
const configPath = () =>
  join(getAgentDir(), "little-coder-workspace-boundary.json");
const DEFAULT_CONFIG: WorkspaceBoundaryConfig = { externalFilePolicy: "ask" };
const POLICY_OPTIONS: ExternalFilePolicy[] = ["deny", "ask", "accept"];

let saveConfigQueue: Promise<void> = Promise.resolve();

async function loadConfig(): Promise<WorkspaceBoundaryConfig> {
  try {
    const raw = JSON.parse(await readFile(configPath(), "utf8"));
    return {
      externalFilePolicy: POLICY_OPTIONS.includes(raw.externalFilePolicy)
        ? raw.externalFilePolicy
        : DEFAULT_CONFIG.externalFilePolicy,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

async function saveConfig(config: WorkspaceBoundaryConfig): Promise<void> {
  const snapshot = JSON.stringify(config, null, 2) + "\n";
  saveConfigQueue = saveConfigQueue.then(async () => {
    await mkdir(dirname(configPath()), { recursive: true });
    await writeFile(configPath(), snapshot, "utf8");
  });
  return saveConfigQueue;
}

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
interface BashAllowState {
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
function currentBashAllow(): BashAllowState | undefined {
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
function formatPrefixList(list: string[]): string {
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
  void migrateBashAllowToSecurityPrefixes(cwd).catch(() => {
    /* the fail-safe fallback flag is set inside the migration itself */
  });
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

// Strip exactly ONE pair of matching surrounding quotes (after whitespace
// collapse): `/allow "make test"` stores `make test `, not `"make test" `
// (the latter would never match — quotes are consumed as quoting chars by
// the segment scanner). Mismatched quotes are never stripped. No
// recursion: `""x""` -> `"x"`.
function normalizeAllowPrefixDetail(raw: string): {
  prefix: string;
  quotesStripped: boolean;
} {
  let s = raw.trim().replace(/\s+/g, " ");
  let quotesStripped = false;
  if (
    s.length >= 2 &&
    (s[0] === `"` || s[0] === "'") &&
    s[s.length - 1] === s[0]
  ) {
    s = s.slice(1, -1).trim().replace(/\s+/g, " ");
    quotesStripped = true;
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

/** Split a /allow|/deny argument string into the raw command and the
 *  --global flag. A standalone `--global` token (anywhere in the args) selects
 *  the global scope (honored in every repo) instead of the current repo's key.
 *  Remaining tokens are re-joined with single spaces — internal whitespace is
 *  collapsed the same way normalizeAllowPrefixDetail does, so re-joining here is
 *  lossless for the downstream normalization. */
export function splitGlobalFlag(args: string | undefined): {
  command: string;
  global: boolean;
} {
  let global = false;
  const parts: string[] = [];
  for (const t of (args ?? "").trim().split(/\s+/)) {
    if (t === "") continue;
    if (t === "--global") global = true;
    else parts.push(t);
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

export function hasShellControlOperator(command: string): boolean {
  return /[;&|`$<>]/.test(command) || /\$\(|\n|\r/.test(command);
}

/**
 * Diagnostic-whitelist patterns that execute repo code through the TS
 * toolchain — governed by the `typescript` sandbox policy (allow → safe;
 * deny/ask → classified as "typescript").
 */
export const TYPESCRIPT_DIAGNOSTIC_PATTERNS: readonly RegExp[] = [
  /^npm\s+(?:run\s+)?typecheck(?:\s+--\s+(?:--?[\w:-]+(?:[= ][\w:./-]+)?\s*)*)?$/,
  /^npm\s+(?:run\s+)?lint(?:\s+--\s+(?:--?[\w:-]+(?:[= ][\w:./-]+)?\s*)*)?$/,
  /^npm\s+(?:run\s+)?test(?:\s+(?:--|run|--?[\w:-]+(?:[= ][\w:./@-]+)?|[\w@./:-]+))*$/,
  /^npx\s+(?:--yes\s+)?tsc\s+--noEmit(?:\s+--?[\w:-]+(?:[= ][\w:./-]+)?)*$/,
  /^npx\s+(?:--yes\s+)?vitest(?:\s+(?:run|--?[\w:-]+(?:[= ][\w:./@-]+)?|[\w@./:-]+))*$/,
];

/**
 * Diagnostic-whitelist patterns that do NOT execute repo code (dependency
 * tree display, registry queries, skill discovery) — unconditionally safe,
 * outside every sandbox policy's scope.
 */
export const NON_TS_DIAGNOSTIC_PATTERNS: readonly RegExp[] = [
  /^npm\s+(?:list|ls)(?:\s+(?:--?[\w:-]+(?:[= ][\w:./@-]+)?|[\w@./-]+))*$/,
  /^npm\s+(?:view|info)\s+[\w@./-]+(?:\s+[\w.-]+)?(?:\s+--json)?$/,
  /^npx\s+(?:--yes\s+)?skills(?:\s+(?:--help|-h|find|list|show|info|search)(?:\s+[\w@./:,-]+)*)?$/,
];

function isSingleDiagnosticCommand(
  command: string,
  patterns: readonly RegExp[],
): boolean {
  if (typeof command !== "string" || command.length === 0) return false;
  // A raw newline in the ORIGINAL (pre-collapse) command means the input
  // spans lines, so it cannot be a SINGLE diagnostic command: the collapse
  // below would otherwise hide `npm test\nrm -rf /` as the single
  // `npm test rm -rf /`. Newline-separated diagnostics are still allowed —
  // evaluateBashGated's segment scan checks each line independently (each
  // must itself be a diagnostic or a safe-prefix command), the same
  // semantics as `&&`.
  if (/\n/.test(command)) return false;
  const c = command.trim().replace(/\s+/g, " ");
  if (hasShellControlOperator(c)) return false;
  return patterns.some((pattern) => pattern.test(c));
}

export function isTypescriptDiagnosticCommand(command: string): boolean {
  return isSingleDiagnosticCommand(command, TYPESCRIPT_DIAGNOSTIC_PATTERNS);
}

export function isNonTsDiagnosticCommand(command: string): boolean {
  return isSingleDiagnosticCommand(command, NON_TS_DIAGNOSTIC_PATTERNS);
}

function isSafeSingleDiagnosticCommand(command: string): boolean {
  return (
    isTypescriptDiagnosticCommand(command) || isNonTsDiagnosticCommand(command)
  );
}

function isSafeDiagnosticCommand(command: string): boolean {
  const c = command.trim().replace(/\s+/g, " ");
  // A raw newline in the ORIGINAL (pre-collapse) command means the input
  // spans lines, so it cannot be a SINGLE diagnostic command: the collapse
  // above would otherwise hide `npm test\nrm -rf /` as the single
  // `npm test rm -rf /`. Newline-separated diagnostics are still allowed —
  // evaluateBashGated's segment scan then checks each line independently (each
  // must itself be a diagnostic or a safe-prefix command), the same
  // semantics as `&&`.
  if (/\n/.test(command)) return false;
  if (isSafeSingleDiagnosticCommand(c)) return true;
  // Allow && chaining only; reject all other shell operators.
  // Strip && before checking for other operators (&& contains &).
  const withoutAndAnd = c.replace(/\s*&&\s*/g, " ");
  if (hasShellControlOperator(withoutAndAnd)) return false;
  const parts = c.split(/\s+&&\s+/);
  return parts.length > 1 && parts.every(isSafeSingleDiagnosticCommand);
}

function normalizeCargoCommand(c: string): string {
  // Strip `+nightly` or other toolchain overrides from cargo commands before matching.
  // e.g. "cargo +nightly check " -> "cargo check "
  return c.replace(/\bcargo\s+\+\w+\s+/g, "cargo ");
}

/**
 * Word-boundary prefix match. A space-terminated prefix ("git add ") carries
 * its own boundary; it also matches the bare command ("git add" — the
 * idiomatic no-args form) but never a longer word. A NON-space-terminated
 * prefix ("flutter test") must match the exact command or one followed by
 * whitespace — a bare `startsWith` would let "flutter testing" (or
 * "lsof" for "ls") match, silently broadening the allowlist.
 */
function matchesSafePrefix(segment: string, p: string): boolean {
  if (p.endsWith(" ")) return segment.startsWith(p) || segment === p.trim();
  return (
    segment === p || segment.startsWith(p + " ") || segment.startsWith(p + "\t")
  );
}

function isSafePrefixCommand(
  segment: string,
  prefixes: readonly string[],
): boolean {
  if (isSafeSingleDiagnosticCommand(segment)) return true;
  const normalized = normalizeCargoCommand(segment);
  return (
    prefixes.some((p) => matchesSafePrefix(segment, p)) ||
    prefixes.some((p) => matchesSafePrefix(normalized, p))
  );
}

/**
 * Detailed result of scanning a bash command for shell control operators.
 * - `segments`: the command split on top-level `;`, `&&`, `||`, `|`, and
 *   unquoted newlines (blank lines skipped)
 * - `forbidden`: a disallowed shell operator appeared outside quotes
 * - `malformed`: a segment would be empty (e.g. `ls |`) or nothing is left
 *   to run (empty input / only blank lines)
 */
export type BashSegmentScan =
  | { kind: "segments"; segments: string[] }
  | { kind: "forbidden"; operator: string }
  | { kind: "malformed" };

/**
 * Operator name to report when a `$` expansion at `text[i]` is forbidden:
 * `$(` (command substitution), `${` (an unbalanced braced form), or a
 * bare `$` fallback.
 */
function dollarOperatorName(text: string, i: number): string {
  if (text[i + 1] === "(") return "$(";
  if (text[i + 1] === "{") return "${";
  return "$";
}

/**
 * Scan a single-quoted span starting at the opening quote: everything
 * inside is literal — bash performs NO expansion in single quotes. Used
 * for quoted spans inside `${...}` words and `$((...))` expressions.
 * Returns the index just past the closing quote, or null when unterminated
 * or (in a no-newline context) spanning a newline.
 */
function scanSingleQuotedSpan(
  text: string,
  start: number,
  allowNewlines: boolean,
): number | null {
  const end = text.length;
  for (let j = start + 1; j < end; j++) {
    const c = text[j];
    if (c === "'") return j + 1;
    if (c === "\n" && !allowNewlines) return null;
  }
  return null;
}

/**
 * Scan a double-quoted span starting at the opening quote, as it appears
 * INSIDE a `${...}` word or `$((...))` expression (bash performs
 * expansion in such spans: `$(...)` there executes). `$` must form a
 * clean expansion, a backtick is forbidden, `\\` escapes the next
 * character (inert). Returns the index just past the closing quote, or
 * null when unterminated or when it performs command substitution.
 */
function scanInnerDoubleQuotedSpan(
  text: string,
  start: number,
  allowNewlines: boolean,
): number | null {
  const end = text.length;
  for (let j = start + 1; j < end; j++) {
    const c = text[j];
    if (c === '"') return j + 1;
    if (c === "`") return null;
    if (c === "$") {
      const e = scanDollarExpansion(text, j, allowNewlines, true); // inside " spans, ' is literal
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "\\") {
      if (j + 1 >= end) return null;
      j += 1; // skip the escaped character as inert
      continue;
    }
    if (c === "\n" && !allowNewlines) return null;
  }
  return null;
}

/**
 * Scan `$(( ... ))` arithmetic starting at the `$`. Bash performs
 * expansion inside arithmetic — variable references, and command
 * substitution in both bare (`$(( $(cmd) ))`) and quoted (`$(( "$(cmd)" ))`)
 * form — so the expression is walked with the same rules: `$` must form
 * a clean expansion, a backtick is forbidden, quoted spans are scanned,
 * parentheses must balance, and a raw backslash is not modeled (flagged).
 * Returns the index just past the closing `))`, or null.
 */
function scanArithmetic(
  text: string,
  start: number,
  allowNewlines: boolean,
  inDoubleQuotes: boolean,
): number | null {
  const end = text.length;
  let depth = 1;
  for (let j = start + 3; j < end; j++) {
    const c = text[j];
    if (c === "$") {
      const e = scanDollarExpansion(text, j, allowNewlines, inDoubleQuotes);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return j + 1;
    } else if (c === "`") return null;
    else if (c === '"') {
      const e = scanInnerDoubleQuotedSpan(text, j, allowNewlines);
      if (e === null) return null;
      j = e - 1;
      continue;
    } else if (c === "\\") return null;
    else if (c === "\n" && !allowNewlines) return null;
    // A `'` is an ORDINARY character here: single quotes have NO quoting
    // effect in an arithmetic expression (verified: `$(( 'a$(cmd)' ))`
    // executes `cmd`), so its content is still walked by the loop.
  }
  return null; // unbalanced
}

/**
 * Scan `${ ... }` parameter expansion starting at the `$`. Bash performs
 * expansion in every position inside the braces — the `:-`/`:=`/`:+`/`:?`
 * word, the `#`/`%` pattern, the `/` pattern and replacement, the
 * `:offset:length` operands (arithmetic context), the `[ ]` array
 * subscript (arithmetic context) — and quoted spans may appear, so the
 * interior is walked with the same rules: `$` must form a clean
 * expansion (recursively), a backtick is forbidden, quoted spans are
 * scanned, `\\` escapes the next character, and braces must balance (a
 * bare `{` in a word only makes the scan strictly wider, never narrower
 * than bash's own first-`}` close, so no text bash would expand is left
 * unchecked).
 *
 * Quote context matters (verified against bash): when the expansion sits
 * inside a double-quoted span or a heredoc body (double-quote expansion
 * semantics), a `'` in the interior is an ORDINARY character — its
 * content is still walked (a backtick or `$(…)` inside it executes) —
 * while a `"` span is a real quoted span. In a BARE word a `'` span is a
 * real single-quoted span (literal content, expansion inhibited) and a
 * `"` span a real double-quoted span.
 */
function scanBraced(
  text: string,
  start: number,
  allowNewlines: boolean,
  inDoubleQuotes: boolean,
): number | null {
  const end = text.length;
  let depth = 1;
  for (let j = start + 2; j < end; j++) {
    const c = text[j];
    if (c === "$") {
      const e = scanDollarExpansion(text, j, allowNewlines, inDoubleQuotes);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "'" && !inDoubleQuotes) {
      const e = scanSingleQuotedSpan(text, j, allowNewlines);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === '"') {
      const e = scanInnerDoubleQuotedSpan(text, j, allowNewlines);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return j + 1;
    } else if (c === "`") return null;
    else if (c === "\\") {
      if (j + 1 >= end) return null;
      j += 1; // skip the escaped character as inert
      continue;
    } else if (c === "\n" && !allowNewlines) return null;
  }
  return null; // unbalanced
}

/**
 * Scan the `$` expansion starting at `start` (text[start] === "$"), in a
 * context where bash performs expansion (a bare word, a double-quoted
 * span, a `${...}` interior, a `$((...))` expression). Returns the index
 * just past the expansion, or null when the form performs command
 * substitution (`$(...)` or a backtick) or is unbalanced — the caller
 * flags null as forbidden. `allowNewlines` is true when the surrounding
 * context is a double-quoted span or a heredoc body line (where a
 * multi-line `${...}`/`$((...))` is legal bash); false elsewhere.
 *
 *   $NAME / $DIGIT / $SINGLE  variable or special parameter — inert
 *   $ (nothing after)         literal in bash — inert
 *   ${ ... }                  walked by scanBraced
 *   $(( ... ))                walked by scanArithmetic
 *   $( ... )                  command substitution — null
 *
 * `allowNewlines` is true when the surrounding context is a double-quoted
 * span or a heredoc body line (a multi-line form is legal bash there).
 * `inDoubleQuotes` is true when the form sits inside a double-quoted span
 * or a heredoc body (double-quote expansion semantics: a `'` inside a
 * `${...}` word is an ordinary character, not a quote). Call sites:
 * main double-quoted branch (true, true), bare word (false, false),
 * heredoc body line (false, true).
 */
function scanDollarExpansion(
  text: string,
  start: number,
  allowNewlines: boolean,
  inDoubleQuotes: boolean,
): number | null {
  const next = text[start + 1];
  if (next === "(") {
    if (text[start + 2] === "(")
      return scanArithmetic(text, start, allowNewlines, inDoubleQuotes);
    return null; // $(...)
  }
  if (next === "{")
    return scanBraced(text, start, allowNewlines, inDoubleQuotes);
  if (next !== undefined && /[A-Za-z0-9_]/.test(next)) {
    let j = start + 1;
    while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
    return j;
  }
  return start + 1; // special parameter ($? $! $# $@ $* $- $_) or bare $ — the
  // following character, if any, is scanned by the caller as ordinary content
}

/**
 * Scan a command for top-level `;`, `&&`, `||`, `|`, and newline separators
 * that appear OUTSIDE quoted strings, so `grep -E "a|b" file`,
 * `grep 'a&&b' file`, `grep foo | head -20`, `git status; git diff`, and
 * multi-line commands are all understood correctly.
 *
 * `;`, `||`, and newlines are treated like `&&`: each listed segment runs
 * only if listed, and every segment is still checked against the safe
 * prefix list, so `git status; git diff` and
 * `cargo clippy 2>&1 | grep -i supply || echo none` are as safe as the
 * equivalent `&&`/`|` chains. An unquoted newline is bash's command
 * terminator, so multi-line commands are checked line-by-line; blank lines
 * (trailing newlines, empty lines between commands) run nothing and are
 * skipped rather than flagged malformed. A `;`/`&&`/`||`/`|` immediately
 * followed by a newline is still malformed (a dangling separator, as in
 * `ls &&\n` — bash rejects it too).
 *
 * Newlines inside quotes are literal argument content, so multi-line
 * strings such as `git commit -m "subject\n\nbody"` stay a single safe
 * segment. `\r` is an ordinary character everywhere (bash does not treat
 * CR as a metacharacter), so CRLF input trims away cleanly.
 *
 * Forbidden outside quotes: bare `&` (backgrounding), backtick — and a
 * `$` that performs COMMAND substitution. Variable expansion itself is
 * understood (see scanDollarExpansion): `$VAR`, `${parameter…}` (every
 * operator form) and `$((…))` arithmetic are allowed in bare and
 * double-quoted position — and in expanding heredoc bodies — provided
 * they contain no `$(…)`/backtick anywhere they would expand (words,
 * patterns, replacements, offsets, subscripts, arithmetic expressions
 * and the strings inside them); unbalanced forms are flagged so their
 * tail cannot be re-read as inert data. Inside double quotes `\$`,
 * `` \` ``, `\\`, `\"` are inert escapes. Characters inside single
 * quotes are always literal.
 *
 * Redirections and heredocs are understood natively (instead of being
 * blanket-forbidden `<`/`>`):
 * - `<<<word` here-strings: the operand is parsed with the ordinary
 *   rules (its `$`/backtick hazards are caught by the expansion check).
 * - `<<DELIM` / `<<-DELIM` heredocs with a literal delimiter (a bare
 *   word, or a quoted one containing no `$`/backtick; whitespace between
 *   the operator and the word is allowed — `cat << EOF`). The body — from
 *   the next line to the line matching DELIM — is consumed as data and
 *   never parsed as commands. With an UNQUOTED delimiter bash expands the
 *   body with double-quote semantics (single quotes do NOT inhibit
 *   `$()`/backtick), so it is walked with the expansion check: `$VAR`,
 *   clean `${...}` and clean `$((...))` are allowed, `$(...)`/backtick
 *   are not, and a backslash escapes the next character.
 *   Delimiter words containing `\` (bash strips escapes: `<<\EOF` is
 *   delimiter `EOF`) or starting with `~` (bash expands it) are flagged
 *   malformed — the scanner matches delimiters literally and cannot model
 *   those transformations. A non-interactive shell (how these commands
 *   actually run) terminates an unterminated heredoc with end-of-input, so
 *   a body running to EOF is valid.
 * - Input redirects `<word`, `N<word`, `<&N`, `<&-`: any literal word —
 *   reading a file never creates or modifies one.
 * - Output redirects `>`, `>>`, `>|`, `&>`, `N>`, and `>&word` (bash's
 *   all-streams file form, with or without a space): allowed only to
 *   `/dev/null` (cannot create or modify a file) or a path under `/tmp/`
 *   (session scratch space), or an fd dup/close (`&N`, `&-`, e.g. `2>&1`).
 *   On the input side, `<&word` with a non-digit word is a bash error
 *   ("ambiguous redirect"), so it is flagged malformed.
 */
function scanBashSegmentsDetailed(command: string): BashSegmentScan {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const n = command.length;

  const isOuterMeta = (ch: string) =>
    ch === ";" ||
    ch === "&" ||
    ch === "`" ||
    ch === "$" ||
    ch === "<" ||
    ch === ">";

  // True when the previous separator was a `;`/`&&`/`||`/`|` (an empty
  // segment left dangling by it is malformed) rather than a newline (a
  // blank line runs nothing and is simply skipped).
  let trailingSep = false;

  // A digit run immediately before a `<`/`>` operator, separated from the
  // previous word by whitespace, is the redirection's fd number, NOT an
  // argument (bash: `42>f` redirects fd 42; `a2>f` is the argument `a2`
  // plus an fd-less redirect). Drop it from the segment text so the
  // allowlist/diagnostic matchers see the plain command — `npx tsc
  // --noEmit 2>/dev/null` must match exactly like `npx tsc --noEmit`.
  const stripFdNumber = (s: string) => s.replace(/(^|[ \t])[0-9]+$/, "$1");

  // Set when a `#`-comment was skipped on the line that is about to end,
  // so the newline handler knows the line ended with (inert) content and
  // a preceding `;`/`&&`/`||`/`|` is NOT dangling — bash treats `ls && # c`
  // followed by the next line as valid.
  let lineComment = false;

  const flush = () => {
    segments.push(current);
    current = "";
  };

  // Heredoc operators (`<<DELIM` / `<<-DELIM`) are recognized inline; the
  // BODY — from the next line to the line matching DELIM — is consumed in
  // one go when the heredoc-starting line ends (an unquoted newline). A
  // body started by a QUOTED delimiter is pure data (bash performs no
  // expansion in it); a body started by an UNQUOTED delimiter is expanded
  // by bash as if the text were in double quotes — single quotes are
  // ordinary characters there and do NOT inhibit `$()`/backtick — so the
  // body is checked for any UNESCAPED `$` or backtick (only `\$`, `` \` ``,
  // `\\` and backslash-newline are inert). A non-interactive shell
  // (bash -c — how this gate's commands run) terminates an unterminated
  // heredoc with end-of-input, so a body running to EOF is valid, not an
  // error. When one line starts several heredocs (`cat <<A <<B`), their
  // bodies are consumed in order, each up to its own delimiter (bash
  // consumes every body from the input; the LAST one to the same fd is
  // the one actually bound to it).
  type PendingHeredoc = {
    delimiter: string;
    stripTabs: boolean;
    expands: boolean;
  };
  const pendingHeredocs: PendingHeredoc[] = [];

  // True when the line ends with an UNESCAPED backslash — an odd number
  // of trailing backslashes. In an EXPANDING heredoc body (unquoted
  // delimiter) bash removes such a backslash + newline and joins the line
  // with the next physical line BEFORE comparing it to the delimiter.
  const unescapedTrailingBackslash = (s: string): boolean => {
    let count = 0;
    while (count < s.length && s[s.length - 1 - count] === "\\") count += 1;
    return count % 2 === 1;
  };

  const consumeHeredocBodies = (
    start: number,
  ):
    | {
        kind: "ok";
        end: number;
      }
    | { kind: "forbidden"; operator: string } => {
    let p = start;
    while (pendingHeredocs.length > 0) {
      const hd = pendingHeredocs[0];
      for (;;) {
        if (p >= n) {
          // End-of-input before the delimiter: bash -c treats EOF as the
          // delimiter (warning only) — the remainder was the body.
          pendingHeredocs.shift();
          return { kind: "ok", end: n };
        }
        // Assemble the LOGICAL line before the delimiter comparison. An
        // expanding body (unquoted delimiter) has bash strip unescaped
        // backslash + newline continuations first: a line ending in an
        // odd number of backslashes joins with the next physical line
        // (backslash + newline removed), and the JOINED line is what bash
        // compares to the delimiter. A physical-line comparison would miss
        // `EO\` + `F` joining to `EOF` and would treat the commands after
        // bash's (earlier) terminator as inert body data. A quoted
        // delimiter's body is verbatim data — no continuations there.
        // `<<-` strips the leading tabs of the LOGICAL line — after the
        // joins, exactly as bash does (verified: tabs on a continuation
        // line survive the join; only the first physical line's leading
        // tabs are stripped).
        let eol = command.indexOf("\n", p);
        let line = command.slice(p, eol === -1 ? n : eol);
        if (hd.expands) {
          while (unescapedTrailingBackslash(line)) {
            if (eol === -1 || eol + 1 >= n) break; // continuation at end of input: the body simply ends
            const nextEol = command.indexOf("\n", eol + 1);
            const nextEnd = nextEol === -1 ? n : nextEol;
            line = line.slice(0, -1) + command.slice(eol + 1, nextEnd);
            eol = nextEol;
          }
        }
        if (hd.stripTabs) line = line.replace(/^\t+/, "");
        if (line === hd.delimiter) {
          pendingHeredocs.shift();
          p = eol === -1 ? n : eol + 1;
          break; // on to the next pending heredoc's body
        }
        if (hd.expands) {
          // Unquoted-delimiter body: bash expands it with double-quote
          // semantics — single quotes are plain characters and do NOT
          // inhibit command substitution. A backslash escapes the next
          // character (inert); a `$` must form a clean expansion (see
          // scanDollarExpansion — `$VAR`/`${...}`/`$((...))` without
          // command substitution are inert, `$(` and backticks are not).
          // The logical (joined) line is checked as a whole: removing a
          // continuation backslash + newline un-escapes nothing that
          // follows, so this is equivalent to checking each physical
          // line separately.
          let k = 0;
          while (k < line.length) {
            const c2 = line[k];
            if (c2 === "\\") {
              k += 2;
              continue;
            }
            if (c2 === "$") {
              const end = scanDollarExpansion(line, k, false, true);
              if (end === null)
                return {
                  kind: "forbidden",
                  operator: dollarOperatorName(line, k),
                };
              k = end;
              continue;
            }
            if (c2 === "`") return { kind: "forbidden", operator: c2 };
            k += 1;
          }
        }
        p = eol === -1 ? n : eol + 1;
      }
    }
    return { kind: "ok", end: p };
  };

  // A redirect target word ends at whitespace, a newline, end of input,
  // or any shell metacharacter (which the main loop re-interprets).
  const isRedirectWordEnd = (ch: string | undefined) =>
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "<" ||
    ch === ">" ||
    ch === "$" ||
    ch === "`" ||
    ch === "'" ||
    ch === '"';

  // An OUTPUT redirection target is safe when it cannot create or modify a
  // file outside scratch space: /dev/null (discards the data) or a path
  // under /tmp/ (the session scratch directory). Anything else — including
  // a relative path, /tmp itself (a directory), a /tmpx prefix trick, or a
  // `..` path segment (`/tmp/..` resolves lexically outside scratch) — is
  // forbidden. Note the check is lexical: a symlink already under /tmp
  // could still point elsewhere (accepted — same exposure as any /tmp
  // scratch write the user grants).
  const isSafeOutputTarget = (target: string) =>
    target === "/dev/null" ||
    (target.startsWith("/tmp/") && !target.split("/").includes(".."));

  // Parse a redirection target starting at `start` (the index just after
  // the `<`/`>`/`&>` character). The target is `&N`/`&-` (dup from / close
  // an existing fd — no file involved) or a literal word (bare, or quoted
  // and checked with the ordinary quote rules). Input redirections
  // (`allowAnyTarget`) accept any literal word — reading a file never
  // creates or modifies one; output targets must be safe output targets
  // (isSafeOutputTarget: /dev/null or under /tmp/). Returns
  // the last consumed index (inclusive): the caller's `i = end` plus the
  // loop increment resumes right after the target.
  const parseRedirectTarget = (
    start: number,
    allowAnyTarget: boolean,
  ):
    | { kind: "ok"; end: number }
    | { kind: "forbidden" }
    | { kind: "malformed" } => {
    // Parse a literal target word (bare, or quoted and checked with the
    // ordinary quote rules) starting at w0 (leading whitespace allowed);
    // returns the last consumed index (inclusive).
    const parseWord = (
      w0: number,
    ):
      | { kind: "ok"; end: number }
      | { kind: "forbidden" }
      | { kind: "malformed" } => {
      let j = w0;
      while (command[j] === " " || command[j] === "\t") j++;
      if (j >= n || command[j] === "\n") return { kind: "malformed" };
      const q = command[j];
      if (q === "'" || q === '"') {
        let k = j + 1;
        let closed = false;
        while (k < n) {
          const c2 = command[k];
          if (c2 === "\n") break;
          if (q === '"' && (c2 === "`" || c2 === "$"))
            return { kind: "forbidden" };
          if (c2 === q) {
            closed = true;
            break;
          }
          k++;
        }
        if (!closed) return { kind: "malformed" };
        if (allowAnyTarget) {
          // The remainder of the (possibly mixed) word is just a filename.
          let m = k + 1;
          while (m < n && !isRedirectWordEnd(command[m])) m++;
          return { kind: "ok", end: m - 1 };
        }
        if (!isSafeOutputTarget(command.slice(j + 1, k)))
          return { kind: "forbidden" };
        // A quoted output target must be the whole word.
        if (!isRedirectWordEnd(command[k + 1])) return { kind: "forbidden" };
        return { kind: "ok", end: k };
      }
      let k2 = j;
      while (k2 < n && !isRedirectWordEnd(command[k2])) k2++;
      // An unquoted `(` starts a PROCESS SUBSTITUTION (`<(cmd)` / `>(cmd)`)
      // and runs `cmd` — it is never a literal filename in a redirect
      // target position (a real `(` filename must be quoted).
      if (command[j] === "(") return { kind: "forbidden" };
      // bash expands the WHOLE redirect-target word, so a lexical check of
      // the pre-expansion literal cannot bound the post-expansion path:
      // `> /tmp/${X:-../../etc/pwned}` writes outside scratch space. An
      // unquoted `$` directly continuing the bare word (the loop above
      // stops at `$`) is therefore forbidden for OUTPUT targets. Input
      // targets are read-only — `$` there is fine (the main loop still
      // scans the expansion itself, so `$(…)` is caught).
      if (!allowAnyTarget && command[k2] === "$") return { kind: "forbidden" };
      // A quote character directly continuing the bare word extends the
      // target with a quoted span (bash joins quote spans into the word
      // and strips the quotes: `2>/dev/null'x'` writes `/dev/nullx`,
      // verified) — the bare prefix alone is NOT the target. A backtick
      // continuation is caught downstream by the main loop's forbidden
      // check, and a `$` continuation by the check above.
      if (!allowAnyTarget && (command[k2] === "'" || command[k2] === '"'))
        return { kind: "forbidden" };
      if (!allowAnyTarget && !isSafeOutputTarget(command.slice(j, k2)))
        return { kind: "forbidden" };
      return { kind: "ok", end: k2 - 1 };
    };

    let j = start;
    while (command[j] === " " || command[j] === "\t") j++;
    if (j >= n || command[j] === "\n") return { kind: "malformed" };
    if (command[j] === "&") {
      const k = command[j + 1];
      // `&-` (close the fd) is safe for ANY continuation: bash consumes
      // `&-` as the close form and never creates a file (verified:
      // `>&-x` closes the streams and errors on write; no file created).
      if (k === "-") return { kind: "ok", end: j + 1 };
      if (k !== undefined && k >= "0" && k <= "9") {
        let m = j + 1;
        while (m < n && command[m] >= "0" && command[m] <= "9") m++;
        // The digits must be a COMPLETE bash word: bash treats a
        // continued word (`>&1_x`, `>&1$X`, `>&1"q"`, `>&1\\;`) as the
        // all-streams FILE form — verified against bash: it creates the
        // file `1_x` / `1hello` / `1q` / `1;` in the cwd. Only a true
        // word terminator (whitespace, newline, or a shell metacharacter)
        // makes `&N` an fd dup; anything else falls through to the file
        // form, where the /dev/null|/tmp target rule applies.
        const after = command[m];
        if (
          after === undefined ||
          after === " " ||
          after === "\t" ||
          after === "\n" ||
          after === ";" ||
          after === "&" ||
          after === "|" ||
          after === "<" ||
          after === ">" ||
          after === "(" ||
          after === ")"
        )
          return { kind: "ok", end: m - 1 };
        if (allowAnyTarget) return { kind: "malformed" };
        return parseWord(j + 1);
      }
      // A non-digit word after `&`: on the input side (`<&word`) bash
      // rejects it ("ambiguous redirect" — nothing runs), while on the
      // output side (`>&word`, with or without a space) bash redirects
      // all streams to the file — the same target rules as `>` apply.
      if (allowAnyTarget) return { kind: "malformed" };
      return parseWord(j + 1);
    }
    return parseWord(j);
  };

  // Parse a HEREDOC delimiter word starting at j (right after `<<`/`<<-`)
  // with bash's word + quote-stripping rules: the word runs to the next
  // whitespace, newline, end of input, or shell metacharacter, and quoted
  // spans are stripped (any quoted span makes the whole delimiter literal,
  // so the body is not expanded). A trailing `\r` of a CRLF line is an
  // ordinary word character, so a CRLF heredoc-start line yields a
  // delimiter INCLUDING that `\r` (verified against bash — body lines must
  // then match it byte-for-byte, CR included).
  const parseHeredocDelimiter = (
    j: number,
  ):
    | { kind: "ok"; delimiter: string; end: number; expands: boolean }
    | { kind: "forbidden"; operator: string }
    | { kind: "malformed" } => {
    let k = j;
    let delimiter = "";
    let expands = true;
    let sawQuotedSpan = false;
    // bash applies word transformations to the UNQUOTED part of a
    // heredoc delimiter that this scanner does not model: a backslash
    // strips whatever follows, including ordinary characters (`<<\EOF`
    // → delimiter `EOF`, `<<A\B` → `AB`, verified against bash). A
    // leading `~` is NOT expanded in a here-word (`<<~x` → literal `~x`,
    // verified), but is flagged anyway — the scanner does not model
    // here-word word transformations, and both are exotic. Flagging
    // prevents any desync where bash would terminate the body earlier
    // than the literal-matching scanner, smuggling trailing commands
    // into "body data".
    let rawHadBackslash = false;
    let rawStartsTilde = false;
    while (k < n) {
      const c = command[k];
      if (c === "'") {
        const eol = command.indexOf("\n", k + 1);
        const close = command.indexOf("'", k + 1);
        if (close === -1 || (eol !== -1 && close > eol))
          return { kind: "malformed" };
        delimiter += command.slice(k + 1, close);
        expands = false;
        sawQuotedSpan = true;
        k = close + 1;
        continue;
      }
      if (c === '"') {
        let close = -1;
        for (let m = k + 1; m < n; m++) {
          const c2 = command[m];
          if (c2 === "\n") break;
          if (c2 === "`") return { kind: "forbidden", operator: c2 };
          // bash performs NO parameter expansion in a here-word (verified:
          // `<<"A$X"` → delimiter `A$X`; even a MATCHED `$(...)` inside the
          // span is inert — the delimiter is the literal text, and an
          // unmatched one is a parse error) — a bare `$` is an ordinary
          // character. `$(` is flagged anyway, symmetric with the
          // bare-word handling: the scanner does not track substitution
          // balance inside the span.
          if (c2 === "$" && command[m + 1] === "(")
            return { kind: "forbidden", operator: "$(" };
          // bash unescapes \\ (-> \) and \" (-> ") inside the span,
          // which this scanner does not model — the raw-slice delimiter
          // would then differ from bash's, desynchronizing body
          // termination. Flag it, symmetric with the bare-word handling.
          if (c2 === "\\") return { kind: "malformed" };
          if (c2 === '"') {
            close = m;
            break;
          }
        }
        if (close === -1) return { kind: "malformed" };
        delimiter += command.slice(k + 1, close);
        expands = false;
        sawQuotedSpan = true;
        k = close + 1;
        continue;
      }
      if (c === "$" && command[k + 1] !== "(") {
        // bash performs NO parameter expansion in the here-word (verified:
        // `<<A$X` → delimiter `A$X`, `<<$X` → `$X`, trailing `<<A$` → `A$`)
        // — a bare `$` is an ordinary delimiter character. `$(` is a
        // parse-time construct (unmatched → parse error; matched → literal
        // text) the scanner cannot soundly track — break and let the main
        // loop flag it.
        delimiter += c;
        k++;
        continue;
      }
      if (isRedirectWordEnd(c)) break;
      if (c === "\\") rawHadBackslash = true;
      if (c === "~" && delimiter === "" && !sawQuotedSpan)
        rawStartsTilde = true;
      delimiter += c;
      k++;
    }
    if (rawHadBackslash || rawStartsTilde) return { kind: "malformed" };
    // `<<` with nothing after it (not even an empty quoted span) is
    // malformed; `<<''` is a valid empty delimiter (body ends at the
    // first blank line).
    if (delimiter === "" && !sawQuotedSpan) return { kind: "malformed" };
    return { kind: "ok", delimiter, end: k - 1, expands };
  };

  for (let i = 0; i < n; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (quote === "'") {
        // Backslash is literal inside single quotes.
        current += ch;
        continue;
      }
      if (quote === '"') {
        // Inside double quotes a backslash is always inert: it either
        // escapes the next character ($, `, ", \\, newline — neutralized)
        // or is kept literally together with it (anything else) — no
        // command substitution can hide behind either, so both are plain
        // argument data. The escape is RESOLVED to what bash actually
        // passes (\$ -> $, \" -> " — does NOT close the quote, \\ -> \\) rather
        // than inlined verbatim, because downstream program inspection
        // (e.g. the awk overlay) must see the same text the command
        // receives: a verbatim \" desyncs the awk lexer's string tracking
        // and hides command pipes.
        const next = command[i + 1] ?? "";
        if (
          next === "$" ||
          next === '"' ||
          next === "\\" ||
          next === "`" ||
          next === "\n"
        )
          current += next;
        else current += ch + next; // backslash kept literally with next
        i += 1;
        continue;
      }
      // Escaped metacharacters outside quotes are still treated as dangerous
      // (e.g. `find . -exec rm {} \;` must not pass via a literal `;`).
      // (A backslash+newline is bash line continuation: the newline is not
      // in isOuterMeta, so it is consumed as a literal join — same effect.)
      const next = command[i + 1];
      if (next !== undefined && isOuterMeta(next))
        return { kind: "forbidden", operator: next };
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "`") {
        // Backtick command substitution executes its content.
        return { kind: "forbidden", operator: ch };
      } else if (ch === "$") {
        // `$` in double quotes expands: walk the form (see
        // scanDollarExpansion) and allow it only when it cannot perform
        // command substitution — `$VAR`, a clean `${...}`, and a clean
        // `$((...))` are inert, while `$(` (here or nested) and backticks
        // are not.
        const end = scanDollarExpansion(command, i, true, true);
        if (end === null)
          return {
            kind: "forbidden",
            operator: dollarOperatorName(command, i),
          };
        current += command.slice(i, end);
        i = end - 1;
      } else {
        // Newlines inside double quotes are literal (multi-line strings,
        // e.g. `git commit -m "subject\n\nbody"`) — appended like any other
        // argument character.
        current += ch;
      }
      continue;
    }
    // Outside quotes.
    // `#` at the START of a word begins a comment that runs to end of
    // line — the rest of the line is inert text (a `#` mid-word is a plain
    // character, e.g. `a#b`). Without this, an apostrophe inside a comment
    // (`echo hi # don't`) opens a single-quote state that swallows the
    // newline and the next line's commands into the current segment. The
    // comment simply ends the line: the `\n` handler (or the final flush
    // at EOF) closes the segment as usual.
    if (
      ch === "#" &&
      (i === 0 ||
        command[i - 1] === " " ||
        command[i - 1] === "\t" ||
        command[i - 1] === "\n" ||
        command[i - 1] === ";" ||
        command[i - 1] === "&" ||
        command[i - 1] === "|" ||
        command[i - 1] === "<" ||
        command[i - 1] === ">" ||
        command[i - 1] === "(" ||
        command[i - 1] === ")")
    ) {
      const eol = command.indexOf("\n", i);
      if (eol !== -1) lineComment = true;
      // Jump to just before the newline (or the end): the loop increment
      // lands on `\n`, which the normal separator handling below consumes.
      i = eol === -1 ? n - 1 : eol - 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$") {
      // Bare `$` expands in bash (word splitting/globbing of the VALUE
      // is inert for this gate — the value becomes an argument, exactly
      // as a literal word does): walk the form (see scanDollarExpansion).
      // An unbalanced form is flagged so its tail cannot be re-read as
      // inert data.
      const end = scanDollarExpansion(command, i, false, false);
      if (end === null)
        return { kind: "forbidden", operator: dollarOperatorName(command, i) };
      current += command.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        flush();
        trailingSep = true;
        i += 1;
        continue;
      }
      if (command[i + 1] === ">") {
        // `&>` / `&>>` — redirect all streams; safe only to /dev/null or /tmp/.
        let j = i + 2;
        if (command[j] === ">") j += 1;
        const r = parseRedirectTarget(j, false);
        if (r.kind === "forbidden") return { kind: "forbidden", operator: ">" };
        if (r.kind === "malformed") return { kind: "malformed" };
        i = r.end;
        continue;
      }
      // A bare `&` (backgrounding) falls through to the forbidden check
      // below.
    }
    if (ch === ";") {
      // `;` is a sequential separator, exactly like `&&`: every resulting
      // segment is still checked against the safe prefix list, so
      // `git status; git diff` is as safe as `git status && git diff`.
      // Trailing/doubled `;` yields an empty segment → "malformed".
      flush();
      trailingSep = true;
      continue;
    }
    if (ch === "|") {
      // Both `|` (pipeline) and `||` (short-circuit) split segments; every
      // resulting segment is still checked against the safe prefix list.
      if (command[i + 1] === "|") i += 1;
      flush();
      trailingSep = true;
      continue;
    }
    if (ch === "\n") {
      if (pendingHeredocs.length > 0) {
        // This newline ends a heredoc-starting line: its command text
        // becomes a segment (already flushed if the line ended in
        // `;`/`&&`/`|` — `cat <<A;` is valid bash), and the heredoc
        // body/bodies begin on the next line(s).
        if (current.trim() !== "") {
          segments.push(current);
          current = "";
        }
        trailingSep = false;
        const consumed = consumeHeredocBodies(i + 1);
        if (consumed.kind === "forbidden")
          return { kind: "forbidden", operator: consumed.operator };
        i = consumed.end - 1;
        continue;
      }
      // Unquoted newline = bash's command terminator: a sequential
      // separator like `;`, every line checked against the safe prefix
      // list. A blank line (nothing between this and the previous
      // separator) runs nothing → skip it rather than flag malformed,
      // UNLESS the previous separator was a `;`/`&&`/`||`/`|` (a dangling
      // separator before the line end, which bash also rejects).
      if (current.trim() === "") {
        if (trailingSep && !lineComment) return { kind: "malformed" };
      } else {
        segments.push(current);
      }
      current = "";
      trailingSep = false;
      lineComment = false;
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (ch === "<") {
        if (command[i + 1] === "<") {
          if (command[i + 2] === "<") {
            // `<<<word` here-string: skip the operator; the operand word
            // is parsed by the ordinary rules below (its `$`/backtick
            // hazards are caught by the existing checks). The third `<`
            // is at i+2, so i+2 + the loop increment resumes at i+3.
            i += 2;
            continue;
          }
          // `<<DELIM` / `<<-DELIM` heredoc: parse the delimiter word with
          // bash's word + quote-stripping rules; the body is consumed when
          // this line ends.
          let j = i + 2;
          let stripTabs = false;
          if (command[j] === "-") {
            stripTabs = true;
            j += 1;
          }
          // bash allows whitespace between the operator and the delimiter
          // word (`cat << EOF`, `cat <<- EOF`); a `-` after a space is a
          // literal first character, not the strip flag.
          while (command[j] === " " || command[j] === "\t") j++;
          const dw = parseHeredocDelimiter(j);
          if (dw.kind !== "ok") return dw;
          pendingHeredocs.push({
            delimiter: dw.delimiter,
            stripTabs,
            expands: dw.expands,
          });
          i = dw.end;
          continue;
        }
        // Plain `<` (or `N<`) — input redirection: the target is read,
        // never written, so any literal word is safe.
        current = stripFdNumber(current);
        const r = parseRedirectTarget(i + 1, true);
        if (r.kind === "forbidden") return { kind: "forbidden", operator: "<" };
        if (r.kind === "malformed") return { kind: "malformed" };
        i = r.end;
        continue;
      }
      // `>` / `>>` / `>|` (or `N>`) — output redirection: safe only when
      // the target is /dev/null or under /tmp/ (no file created outside
      // scratch space) or an fd dup/close.
      current = stripFdNumber(current);
      let j = i + 1;
      if (command[j] === ">" || command[j] === "|") j += 1;
      const r = parseRedirectTarget(j, false);
      if (r.kind === "forbidden") return { kind: "forbidden", operator: ">" };
      if (r.kind === "malformed") return { kind: "malformed" };
      i = r.end;
      continue;
    }
    if (isOuterMeta(ch)) return { kind: "forbidden", operator: ch };
    current += ch;
  }
  // Final segment: a dangling `;`/`&&`/`||`/`|` at end of input leaves a
  // real empty segment (→ malformed below); a trailing newline (or no
  // separator at all) does not — a trailing newline is just end-of-command.
  if (trailingSep || current.trim() !== "") segments.push(current);
  // Nothing left to run (empty input, or only blank lines): malformed —
  // the same result the unconditional final flush gave before newlines
  // became separators.
  if (segments.length === 0) return { kind: "malformed" };

  const trimmed = segments.map((s) => s.trim());
  if (trimmed.some((s) => s.length === 0)) return { kind: "malformed" };
  return { kind: "segments", segments: trimmed };
}

/**
 * Split a command into top-level `;`/`&&`/`||`/`|`/newline segments, or
 * return null when a forbidden shell control operator appears outside
 * quotes or a segment would be empty (e.g. `ls |`). Unquoted newlines
 * separate segments like `;` (blank lines are skipped, not malformed);
 * newlines inside quotes are literal argument content.
 */
export function scanBashSegments(command: string): string[] | null {
  const result = scanBashSegmentsDetailed(command);
  return result.kind === "segments" ? result.segments : null;
}

/**
 * For a command that starts with `cd`, return the command chained after the
 * leading cd target and its `&&`/`;`/newline separator ("" for a bare `cd`),
 * or "" when the cd line cannot be parsed as a plain path chain. Only
 * horizontal whitespace may separate `cd` from its target: a newline right
 * after `cd` (or its whitespace) terminates the cd parse — the next line is
 * NOT the target (it is a separate segment, re-checked below). The `s` flag
 * lets the chained remainder span multiple lines — the recursive
 * evaluateBashGated re-scans it, so a multi-line remainder is still checked
 * segment-by-segment and nothing smuggles through.
 */
function stripLeadingCdChain(command: string): string {
  const m = command
    .trim()
    .match(/^cd(?:[ \t]+([^;&|`$<>\n]+))?(?:[ \t]*(?:&&|;|\n)[ \t]*(.*))?$/s);
  return m?.[2] ?? "";
}

const ADVISORY_SUFFIX =
  "To have the user execute this command, call the tool 'dangerous_tool' " +
  "with the same command (and an optional timeout) — it prompts " +
  "'Dangerous Command, Execute?' and, if approved, executes the command and " +
  "returns its output. Do not use ask_user for this.\n" +
  "Use /sandbox <python|typescript|dangerous> <allow|deny|ask> to change a " +
  "sandbox policy";

// ─────────────────────────────────────────────────────────────────────────────
// Sandbox policies: allow / deny / ask for language families + the catch-all
// "dangerous" scope (everything the safe-prefix allowlist does not
// pre-approve).
//
//   little_coder.sandbox = { "python": "ask", "typescript": "deny",
//                            "dangerous": "allow" }
//
// Precedence (per scope, fail-safe). Each scope is resolved INDEPENDENTLY
// — a partial `little_coder.sandbox` object in one level only wins for the
// scopes it actually defines; a scope the level does not define (or whose
// value does not parse) falls through to the next level for THAT scope:
// env var (LITTLE_CODER_SANDBOX_PYTHON / LITTLE_CODER_SANDBOX_TYPESCRIPT /
// LITTLE_CODER_SANDBOX_DANGEROUS) → trust-gated settings (project scope
// only when the repo is trusted, then global, then pkg-shipped — the
// standard resolveLittleCoderSettings sources) → defaults (all three
// scopes: ask — nothing the allowlist does not pre-approve runs silently).
// A settings hiccup must never break the gate (worst case: defaults).
//
// Scope semantics for a command whose segments classify into a scope:
//   allow — the scope's whitelisted entries stay pre-approved (opt-in:
//           set it with /sandbox or a settings file);
//   deny  — blocked, with a reason pointing the agent at dangerous_tool;
//   ask   — a 'Dangerous Command, Execute?' prompt (bell, like ask_user);
//           approved → the command executes, denied → blocked (the default).
//
// The python scope covers the whitelisted entries that run python code
// (python / python3 / pytest); the typescript scope covers the whitelisted
// TS toolchain entries (tsc / jest) plus the TS diagnostics that execute
// repo code (npx tsc --noEmit, npx vitest, npm run typecheck|lint|test).
// `npm list`/`npm view` and `npx skills` are read-only diagnostics and stay
// unconditionally safe. A policy governs its whole family regardless of
// where an allow entry came from (a /allow "python3 " does NOT resurrect
// execution while python: deny — the stricter, more explicit policy wins).
//
// The dangerous scope is the catch-all: any segment that matches NO
// effective prefix (built-in ∪ env ∪ settings), and any forbidden shell
// operator / malformed command. Its default is ask, so out of the box every
// command the allowlist does not pre-approve is user-confirmed.
export type SandboxPolicy = "allow" | "deny" | "ask";
export type SandboxScope = "python" | "typescript" | "dangerous";

export interface SandboxPolicies {
  python: SandboxPolicy;
  typescript: SandboxPolicy;
  dangerous: SandboxPolicy;
}

export const DEFAULT_SANDBOX_POLICIES: SandboxPolicies = {
  python: "ask",
  typescript: "ask",
  dangerous: "ask",
};

/**
 * The pre-policy allow/deny gate (python/typescript allowed, dangerous
 * denied) — the classic SAFE_PREFIXES whitelist. isSafeBash/bashBlockReason
 * keep reporting against this classic view: they answer "does the allowlist
 * pre-approve this command?", independent of the interactive defaults.
 */
export const CLASSIC_GATE_POLICIES: SandboxPolicies = {
  python: "allow",
  typescript: "allow",
  dangerous: "deny",
};

export const SANDBOX_SCOPES: readonly SandboxScope[] = [
  "python",
  "typescript",
  "dangerous",
];

const SANDBOX_POLICY_VALUES: readonly string[] = ["allow", "deny", "ask"];

const SANDBOX_ENV: Record<SandboxScope, string> = {
  python: "LITTLE_CODER_SANDBOX_PYTHON",
  typescript: "LITTLE_CODER_SANDBOX_TYPESCRIPT",
  dangerous: "LITTLE_CODER_SANDBOX_DANGEROUS",
};

export function parseSandboxPolicy(value: unknown): SandboxPolicy | null {
  return typeof value === "string" && SANDBOX_POLICY_VALUES.includes(value)
    ? (value as SandboxPolicy)
    : null;
}

/** Whitelisted entries that run python code (interpreter + test runner). */
export const PYTHON_SAFE_PREFIXES: readonly string[] = [
  "python ",
  "python3 ",
  "pytest",
  "pytest ",
];

/** Whitelisted entries that run the TS toolchain (compiler + test runner). */
export const TYPESCRIPT_SAFE_PREFIXES: readonly string[] = [
  "tsc",
  "tsc ",
  "jest",
  "jest ",
];

/** The level that supplied a scope's policy (for the status views). */
export type SandboxPolicySource =
  "default" | "env" | "project" | "global" | "pkg" | "session";

/** Result of per-scope sandbox policy resolution, with per-scope sources. */
export interface SandboxPolicyResolution {
  policies: SandboxPolicies;
  sources: Record<SandboxScope, SandboxPolicySource>;
}

type SettingsNamespaces = {
  project: Record<string, unknown> | null;
  global: Record<string, unknown> | null;
  pkg: Record<string, unknown> | null;
};

type SettingsLevel = "project" | "global" | "pkg";

/**
 * First settings level (trusted project → global → pkg) whose
 * `sandbox[scope]` value PARSES — a per-scope walk, so a partial object at
 * one level never shadows other scopes at a lower level. Returns null when
 * no level supplies a valid value for this scope.
 */
function resolveSettingsPolicyForScope(
  r: SettingsNamespaces,
  trusted: boolean,
  scope: SandboxScope,
): [SandboxPolicy, SettingsLevel] | null {
  const candidates: Array<[SettingsLevel, Record<string, unknown> | null]> = [];
  if (trusted && r.project) candidates.push(["project", r.project]);
  if (r.global) candidates.push(["global", r.global]);
  if (r.pkg) candidates.push(["pkg", r.pkg]);
  for (const [level, ns] of candidates) {
    const sandbox = ns ? (ns as Record<string, unknown>)["sandbox"] : undefined;
    if (sandbox && typeof sandbox === "object" && !Array.isArray(sandbox)) {
      const parsed = parseSandboxPolicy(
        (sandbox as Record<string, unknown>)[scope],
      );
      if (parsed) return [parsed, level];
    }
  }
  return null;
}

/**
 * Resolve the effective sandbox policies for `cwd` (see the section header):
 * per-scope env var → settings (first parseable value, trusted project →
 * global → pkg) → defaults. Never throws; a settings read failure simply
 * contributes nothing (env/default still apply).
 */
export function resolveSandboxPoliciesDetailed(
  cwd: string,
): SandboxPolicyResolution {
  const policies: SandboxPolicies = { ...DEFAULT_SANDBOX_POLICIES };
  const sources: Record<SandboxScope, SandboxPolicySource> = {
    python: "default",
    typescript: "default",
    dangerous: "default",
  };
  let r: SettingsNamespaces | null = null;
  let trusted = false;
  try {
    const resolved = resolveLittleCoderSettings(cwd);
    r = {
      project: resolved.project,
      global: resolved.global,
      pkg: resolved.pkg,
    };
    trusted = isProjectTrustedFailClosed(cwd, resolved.defaultProjectTrust);
  } catch {
    // settings hiccup — settings levels contribute nothing
  }
  for (const scope of SANDBOX_SCOPES) {
    const fromEnv = parseSandboxPolicy(process.env[SANDBOX_ENV[scope]]);
    if (fromEnv) {
      policies[scope] = fromEnv;
      sources[scope] = "env";
      continue;
    }
    if (r) {
      const hit = resolveSettingsPolicyForScope(r, trusted, scope);
      if (hit) {
        policies[scope] = hit[0];
        sources[scope] = hit[1];
        continue;
      }
    }
  }
  return { policies, sources };
}

/**
 * Policies only (back-compat entry point for existing importers/tests).
 * @see resolveSandboxPoliciesDetailed for the per-scope sources.
 */
export function resolveSandboxPolicies(cwd: string): SandboxPolicies {
  return resolveSandboxPoliciesDetailed(cwd).policies;
}

// ── freshness-keyed memo (the per-bash-call hot path) ─────────────────────
// The gate resolves the policies once per bash call; without a memo that
// means up to three full settings-file reads + the trust store on EVERY
// shell command. The memo keys on lstat `${mtimeMs}:${size}` freshness of
// every file the resolution can read (project/global/pkg settings + the
// trust store) plus the three sandbox env vars — so a /sandbox edit,
// settings change, trust change or env change flips the key and the next
// call re-resolves (no reload), while steady-state calls are lstat-only.
// Same pattern as bash-cwd's bash_max_output_bytes limit and the
// settings module's fileFreshnessKey.
let sandboxPolicyMemo: {
  key: string;
  resolution: SandboxPolicyResolution;
} | null = null;

/** Test helper: drop the freshness-keyed resolution memo. */
export function resetSandboxPolicyMemo(): void {
  sandboxPolicyMemo = null;
}

function sandboxPolicyMemoKey(cwd: string): string {
  return [
    `sandbox|${cwd}|`,
    fileFreshnessKey(join(cwd, ".pi", "settings.json")) ?? "-",
    fileFreshnessKey(join(getAgentDir(), "settings.json")) ?? "-",
    fileFreshnessKey(join(pkgSettingsRoot(), ".pi", "settings.json")) ?? "-",
    fileFreshnessKey(join(getAgentDir(), "trust.json")) ?? "-",
    process.env[SANDBOX_ENV["python"]] ?? "-",
    process.env[SANDBOX_ENV["typescript"]] ?? "-",
    process.env[SANDBOX_ENV["dangerous"]] ?? "-",
  ].join("|");
}

/**
 * Per-scope resolution (see resolveSandboxPoliciesDetailed), memoized on
 * the freshness key above. Never throws (falls through to the uncached
 * resolver, which is itself fail-safe). The returned resolution object is
 * memoized by reference — treat it as read-only.
 */
export function resolveSandboxPoliciesDetailedCached(
  cwd: string,
): SandboxPolicyResolution {
  const key = sandboxPolicyMemoKey(cwd);
  if (sandboxPolicyMemo && sandboxPolicyMemo.key === key)
    return sandboxPolicyMemo.resolution;
  const resolution = resolveSandboxPoliciesDetailed(cwd);
  sandboxPolicyMemo = { key, resolution };
  return resolution;
}

/**
 * Decision for a bash command under the sandbox gate.
 * - allow: the command is pre-approved (every segment is safe under the
 *   given policies) — execute as-is.
 * - ask: some segment (or the command's shell structure) is governed by a
 *   policy set to 'ask' — the caller prompts the user ('Dangerous Command,
 *   Execute?'); approved → execute, denied → block.
 * - block: a 'deny' policy applies — the command is blocked with `reason`
 *   (which points the agent at the dangerous_tool tool).
 */
export interface BashGateDecision {
  kind: "allow" | "ask" | "block";
  /** Human-readable explanation (ask/block). Empty for allow. */
  reason: string;
  /** The sandbox scope whose policy decided this (ask/block). */
  scope?: SandboxScope;
  /** The offending segment, if any (ask/block). */
  segment?: string;
}

type SegmentClass = "safe" | SandboxScope;

function matchesAnyPrefix(
  command: string,
  prefixes: readonly string[],
): boolean {
  return prefixes.some((p) => matchesSafePrefix(command, p));
}

/** Prefix-list match only (no diagnostic shortcut): the raw segment or its
 *  cargo-normalized form against the effective allowlist. */
function matchesAllowList(
  segment: string,
  prefixes: readonly string[],
): boolean {
  const normalized = normalizeCargoCommand(segment);
  return (
    matchesAnyPrefix(segment, prefixes) ||
    (normalized !== segment && matchesAnyPrefix(normalized, prefixes))
  );
}

/**
 * Classify one scanned segment against the sandbox policies:
 * - non-TS diagnostics (npm list/view, npx skills) are unconditionally safe;
 * - a TS diagnostic / python-family / TS-family match is safe only when its
 *   policy is 'allow' (a deny/ask policy overrides ANY allowlist entry for
 *   that family — the stricter, explicit policy wins);
 * - any other effective-prefix match (built-in ∪ env ∪ settings) is safe;
 * - otherwise it's the catch-all "dangerous" scope.
 */
function classifySegment(
  segment: string,
  prefixes: readonly string[],
  policies: SandboxPolicies,
): SegmentClass {
  const c = segment.trim().replace(/\s+/g, " ");
  if (c.length === 0) return "dangerous";
  if (isNonTsDiagnosticCommand(c)) return "safe";
  if (isTypescriptDiagnosticCommand(c))
    return policies.typescript === "allow" ? "safe" : "typescript";
  if (matchesAnyPrefix(c, PYTHON_SAFE_PREFIXES))
    return policies.python === "allow" ? "safe" : "python";
  if (matchesAnyPrefix(c, TYPESCRIPT_SAFE_PREFIXES))
    return policies.typescript === "allow" ? "safe" : "typescript";
  // awk is allowlisted for read-only text inspection, but its program is
  // code: a program that shells out (or is not inspectable) is caught all
  // the same as any other unlisted command. See awkProgramUnsafe.
  if (isAwkCommand(c) && awkProgramUnsafe(c)) return "dangerous";
  if (matchesAllowList(c, prefixes)) return "safe";
  return "dangerous";
}

// ---------------------------------------------------------------------------
// awk program inspection (the overlay that makes `awk ` safe)
// ---------------------------------------------------------------------------
// An awk program is code, and POSIX awk can reach the shell from it:
//   1. system("cmd")           — runs a shell
//   2. print/printf … | "cmd"  — command pipe (output)
//   3. "cmd" | getline var     — command pipe (input)
// plus gawk's coprocess extensions (`coproc "cmd"`, `@ "cmd"`, `|&`)
// — and mutate files WITHOUT any shell at all:
//   4. print/printf … > "file" — file-write redirection (`>>` appends)
// classifySegment therefore inspects every awk segment and treats a
// program that uses any of these — or whose program text is not
// inspectable — as a "dangerous"-scope segment (ask/deny like any other
// unlisted command), with a reason that names the cause.
//
// The bash scanner strips quotes (quoted content is inlined verbatim), so
// the segment text can no longer tell which word was the program and which
// were file arguments. We fail closed on that ambiguity: EVERY word from
// the program word onward is scanned as if it were program text.
// Consequences:
//   - a file argument containing a lone `|`, `system(`, `@`, or an odd
//     `/` can cause a FALSE POSITIVE (blocked) — rare, safe direction;
//   - file arguments are DATA to awk and can never execute — so there are
//     no false negatives from the treatment.
// A `$VAR`/`${...}`/`$N` form inside the program text is treated as inert
// data — the same stance the gate takes toward expansion values everywhere
// else: the full command text (including any variable assignments in
// earlier segments of the chain) is what the user approves. `$(…)` and
// backticks never reach here: the bash scanner already forbids them.
// An UNTERMINATED string/regex at end of segment is ALLOWED: awk compiles
// the whole program before executing anything, so a program that fails to
// parse cannot execute at all (awk reports a syntax error and runs nothing).

function isAwkCommand(segment: string): boolean {
  return segment === "awk" || segment.startsWith("awk ");
}

/** True when the awk segment's program executes shell commands, writes
 *  files (print/printf redirection), or is not inspectable (see the
 *  section comment above). */
function awkProgramUnsafe(segment: string): boolean {
  const words = segment.trim().replace(/\s+/g, " ").split(" ");
  let i = 1; // words[0] === "awk"
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    if (w === "--") {
      i += 1;
      break;
    }
    if (w === "-v") {
      i += 2; // -v assignment: the value is data, not code
      continue;
    }
    if (w === "-F") {
      i += 2; // -F sep: the separator is data
      continue;
    }
    if (w.startsWith("-F")) {
      i += 1; // -F<sep> combined form
      continue;
    }
    if (w.startsWith("-f") || w.startsWith("--file")) return true; // program from a file: uninspectable
    // Any other flag (-W, -b, --lint, …) is not modeled: fail closed.
    return true;
  }
  if (i >= words.length) return true; // no program: awk reads it from stdin
  // Program word through end of segment, scanned as program text (file
  // words included — see the section comment).
  return awkTextExecutesShell(words.slice(i).join(" "));
}

// `/` starts a regex (not division) when the last significant code token
// is one of these — or at input start (""), where awk's main-rule pattern
// position sits.
const AWK_REGEX_CONTEXT = new Set([
  "",
  "(",
  "{",
  "}",
  ";",
  ",",
  "?",
  ":",
  "op",
  "if",
  "while",
  "for",
  "in",
  "do",
  "else",
  "return",
]);

const AWK_KEYWORDS = new Set([
  "if",
  "while",
  "for",
  "in",
  "do",
  "else",
  "return",
]);

/** Scan awk program text (quotes already stripped by the bash scanner)
 *  for shell-execution constructs and file mutations. True on: a
 *  `system` call; a lone `|` (command pipe — `||` is logical OR and
 *  safe); `@` or `coproc` (gawk coprocess); `>` (or `>>`) inside a
 *  print/printf statement (file-write redirection — in awk a print
 *  statement's `>` is NEVER a comparison). String literals, comments,
 *  and regex literals are skipped. */
function awkTextExecutesShell(text: string): boolean {
  let last = ""; // last significant code token (drives the `/` context)
  // Set once a print/printf statement word is seen, cleared at statement
  // boundaries (`;` `{` `}`). In awk, print and printf are statement-form
  // builtins (print is reserved; printf has no expression form), so a
  // word that IS one of them IS the statement — fail closed on the
  // ambiguity, same stance as the file-argument treatment above.
  let printCtx = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipAwkQuoted(text, i, ch);
      if (end < 0) return false; // unterminated: unparseable → cannot run
      i = end;
      last = "value";
      continue;
    }
    if (ch === "#") return false; // comment to end of segment: inert
    if (ch === "|") {
      if (text[i + 1] === "|") {
        i += 1; // logical OR
        last = "op";
        continue;
      }
      return true; // command pipe (output or input)
    }
    if (ch === ">") {
      if (printCtx) return true; // print/printf file-write redirection
      last = "op"; // a comparison `a > b` outside a print statement
      continue;
    }
    if (ch === "@") return true; // gawk coproc
    if (ch === "/") {
      if (AWK_REGEX_CONTEXT.has(last)) {
        const end = skipAwkQuoted(text, i, "/");
        if (end < 0) return false; // unterminated regex: unparseable
        i = end;
        last = "value";
      } else {
        last = "op"; // division
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1;
      const word = text.slice(i, j);
      if (word === "system") {
        let k = j;
        while (k < text.length && text[k] === " ") k += 1;
        if (text[k] === "(") return true;
      }
      if (word === "coproc") return true; // gawk coproc keyword
      if (word === "print" || word === "printf") printCtx = true;
      last = AWK_KEYWORDS.has(word) ? word : "ident";
      i = j - 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j += 1;
      i = j - 1;
      last = "num";
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "$") last = "value";
    else if (ch === "(" || ch === "{" || ch === "}") {
      last = ch;
      printCtx = false; // statement boundary
    } else if (ch === ";") {
      printCtx = false; // statement boundary
      last = "op";
    }
    // else: , : ? = < + - * % ! & ~ . and anything else
    else last = "op";
  }
  return false;
}

/** Skip a quoted span (awk string literal or regex literal) starting at
 *  the opening quote; backslash escapes the next character. Returns the
 *  index just past the closing quote, or -1 when unterminated. */
function skipAwkQuoted(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i += 1;
    } else if (text[i] === quote) {
      return i + 1;
    }
  }
  return -1;
}

/**
 * dangerous_tool "For this Session" recall: is this one SEGMENT an explicit
 * "For this Session" approval? Only a session-scope "allow" that
 * word-boundary-matches the segment counts (the user's own grant — honored
 * even for a family scope the sandbox policy would otherwise gate). "deny"/
 * "ask" never recall (they still block or prompt), and a segment with no
 * policy opinion — e.g. an allowlisted-but-never-approved command — does NOT
 * recall, so only commands the user approved "For this Session" run
 * un-prompted. The caller splits the command into segments FIRST, so this
 * only ever sees one command: `X && <tail>` is two segments and an
 * unapproved <tail> fails here, keeping the escape channel no looser than
 * the bash gate.
 */
function recallCoversSegment(
  segment: string,
  prefixPolicy: (segment: string) => PrefixPolicyResult | null,
): boolean {
  const pp = prefixPolicy(segment);
  if (!pp || pp.policy === null) return false;
  if (pp.policy === "deny") return false; // blocked upstream; fail closed
  if (pp.policy === "ask") return false; // "ask" still means prompt
  return pp.policy === "allow" && pp.source === "session";
}

function scopeBaseReason(scope: SegmentClass, segment?: string): string {
  switch (scope) {
    case "python":
      return `python sandbox policy: segment "${segment}" would run python code, which is not pre-approved by policy`;
    case "typescript":
      return `typescript sandbox policy: segment "${segment}" would run the TS toolchain, which is not pre-approved by policy`;
    default:
      if (segment && isAwkCommand(segment) && awkProgramUnsafe(segment))
        return `bash whitelist: awk program in "${segment}" performs an unsafe operation (system(), a command pipe, coproc, print/printf file-write redirection, or an uninspectable program form), which is not pre-approved`;
      return `bash whitelist: "${segment}" is not in SAFE_PREFIXES`;
  }
}

/** An ask decision produced by a per-prefix `ask` policy (not a sandbox
 *  scope): the segment matches a prefix set to "ask" in
 *  little_coder.security.prefixes (or the session blanket). */
function prefixAskDecision(
  segment: string,
  pp: PrefixPolicyResult,
): BashGateDecision {
  return {
    kind: "ask",
    scope: "dangerous",
    segment,
    reason: `security prefix policy: segment "${segment}" matches prefix "${pp.prefix ?? ""}" with policy "ask"`,
  };
}

function policyDecision(
  scope: SandboxScope,
  policies: SandboxPolicies,
  baseReason: string,
  segment?: string,
): BashGateDecision {
  const policy = policies[scope];
  if (policy === "allow") return { kind: "allow", reason: "" };
  if (policy === "ask")
    return { kind: "ask", reason: baseReason, scope, segment };
  return {
    kind: "block",
    reason: `${baseReason}. ${ADVISORY_SUFFIX}`,
    scope,
    segment,
  };
}

/** Strip the safe stderr-redirect forms before a control-operator scan:
 *  "2>/dev/null" (discard stderr to a fixed safe path) and "2>&1" (merge
 *  stderr into stdout) — neither creates a file nor loses data, so neither
 *  is a control operator. Kept in one place so the bash gate and the
 *  dangerous_tool recall path can never drift on what counts as safe. */
function stripSafeStderrRedirects(command: string): string {
  // Strip the safe `2>&1` stderr dup so the native scanner sees the plain
  // command. The strip must preserve the command's line structure: a
  // cross-line strip desynchronizes heredoc body tracking from bash — e.g.
  // `cat <<'2>&1'` + a body line `2>&1`: bash terminates the body at that
  // line and runs everything after it, while a `\s`-matching strip deleted
  // the line (with its newline) AND mangled the quoted here-word to `''`,
  // silently swallowing the following commands as inert data.
  // Only `2>&1` is stripped, and the decision depends ONLY on the
  // following character (a digit keeps `2>&10` for the native fd-dup
  // handling) — never on surrounding quote state. That makes the
  // transformation a pure function of each line's text, so a heredoc
  // delimiter word and a body line with the same text transform
  // identically (same text → same strip), and the scanner's and bash's
  // body terminators always land on the same line.
  // Stripping is sound in every position (target, quotes, heredoc
  // bodies): `N>&<word>` with a non-numeric word either dups an fd or
  // is a parse error ("ambiguous redirect") — bash NEVER creates a
  // file from it (verified), so erasing the redirect cannot hide file
  // creation; inside quotes the text is inert data either way.
  //
  // `2>/dev/null` is deliberately NOT stripped: stripping is only
  // sound when `/dev/null` is a COMPLETE word, but that decision cannot
  // be made purely from the local text — in a quoted heredoc delimiter
  // (`<<'2>/dev/null'`) the safe string is followed by the closing
  // quote, while in the matching body line it is followed by a newline,
  // so any context-sensitive lookahead desynchronizes the scanner's
  // body terminator from bash's (one direction of that desync swallows
  // commands after the true terminator). The native redirect parser
  // handles the target directly: `/dev/null` is allowed, and a
  // continued word (`/dev/null-foo`, `/dev/null'x'`) is forbidden.
  return command.replace(/[ \t]*2>&1(?![0-9])/g, "");
}

export function evaluateBashGated(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  policies: SandboxPolicies = DEFAULT_SANDBOX_POLICIES,
  cwd?: string,
  prefixPolicy?: (segment: string) => PrefixPolicyResult | null,
): BashGateDecision {
  const c = (command ?? "").trim();
  // `cd <target> && …` / `cd <target> ; …` is allowed only when the cd
  // target itself contains no shell metacharacters, resolves inside the
  // workspace, and the chained command is itself safe. Without the chain
  // check, any `cd subdir && …` bypasses the whitelist entirely.
  if (cwd && /^cd(\s|$)/.test(c)) {
    const cdHead = c.split(/\s*(?:&&|;|\n)/)[0];
    const cdSegments = scanBashSegments(cdHead);
    if (cdSegments !== null && cdSegments.length === 1 && isNoopCd(c, cwd)) {
      const remainder = stripLeadingCdChain(c);
      if (remainder.trim() === "") return { kind: "allow", reason: "" };
      return evaluateBashGated(
        remainder,
        prefixes,
        policies,
        cwd,
        prefixPolicy,
      );
    }
  }

  // Strip the safe stderr redirects before scanning for control operators
  // (see stripSafeStderrRedirects — the dangerous_tool recall path reuses
  // the SAME helper so the two can never drift on what counts as safe).
  const withoutStderrRedirect = stripSafeStderrRedirects(c);
  const scan = scanBashSegmentsDetailed(withoutStderrRedirect);
  if (scan.kind === "forbidden") {
    // Name the offending operator instead of blaming the first command
    // (e.g. "cargo clippy ... || echo none" must not report on "cargo").
    // The operator violation is structural, so it always falls under the
    // catch-all "dangerous" scope.
    return policyDecision(
      "dangerous",
      policies,
      `bash whitelist: shell operator "${scan.operator}" is not allowed in pre-approved bash commands`,
    );
  }
  if (scan.kind === "malformed" || scan.segments.length === 0) {
    return policyDecision(
      "dangerous",
      policies,
      "bash whitelist: command is empty or has an empty segment after a shell operator",
    );
  }
  let firstAsk: BashGateDecision | null = null;
  for (const segment of scan.segments) {
    // Per-segment PREFIX policy (little_coder.security.prefixes + the
    // session blanket), resolved ONCE per decision batch by the caller.
    // `deny` blocks immediately — checked FIRST, so it beats even the
    // unconditional non-TS diagnostic shortcut; `ask` downgrades an
    // allowlist-safe or scope-allow result to a prompt (the first such
    // segment wins the ask, like any other ask decision); `allow` is
    // neutral (the scope decision already produced the allow). A
    // scope-policy block still wins over any ask — blocks return
    // immediately and only the first ask is collected.
    const pp = prefixPolicy?.(segment) ?? null;
    if (pp?.policy === "deny") {
      return {
        kind: "block",
        scope: "dangerous",
        segment,
        reason:
          `security prefix policy: segment "${segment}" matches prefix "${pp.prefix ?? ""}" with policy "deny". ` +
          ADVISORY_SUFFIX,
      };
    }
    const cls = classifySegment(segment, prefixes, policies);
    if (cls === "safe") {
      if (pp?.policy === "ask" && !firstAsk)
        firstAsk = prefixAskDecision(segment, pp);
      continue;
    }
    const decision = policyDecision(
      cls,
      policies,
      scopeBaseReason(cls, segment),
      segment,
    );
    if (decision.kind === "block") return decision;
    if (decision.kind === "ask") {
      if (!firstAsk) firstAsk = decision;
      continue;
    }
    // scope allow — an `ask` prefix policy still downgrades it to a prompt.
    if (pp?.policy === "ask" && !firstAsk)
      firstAsk = prefixAskDecision(segment, pp);
  }
  if (firstAsk) return firstAsk;
  return { kind: "allow", reason: "" };
}

export function isSafeBash(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  cwd?: string,
): boolean {
  // Classic allowlist view (see CLASSIC_GATE_POLICIES): allow vs block,
  // independent of the interactive (ask-default) policies.
  return (
    evaluateBashGated(command, prefixes, CLASSIC_GATE_POLICIES, cwd).kind ===
    "allow"
  );
}

export function bashBlockReason(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  cwd?: string,
): string | null {
  const result = evaluateBashGated(
    command,
    prefixes,
    CLASSIC_GATE_POLICIES,
    cwd,
  );
  return result.kind === "allow" ? null : result.reason;
}

function getPermissionMode(): "auto" | "accept-all" | "manual" {
  const v = process.env.LITTLE_CODER_PERMISSION_MODE;
  if (v === "accept-all" || v === "manual") return v;
  return "auto";
}

export function isNoopCd(command: string, cwd: string): boolean {
  const trimmed = command.trim();
  // Only horizontal whitespace may separate `cd` from its target: the `s`
  // flag lets the capture span newlines (a `cd` chained to a multi-line
  // remainder), but a newline right after `cd` (or its whitespace) ends the
  // cd parse — that is a bare `cd` (target = $HOME), and the next line is
  // NOT the target. The target is cut at the first &&/;/newline below; the
  // capture is split BEFORE trimming, so a leading newline keeps the target
  // empty instead of becoming the next line's first word.
  const cdMatch = trimmed.match(/^cd[ \t]+(.*)$/s) ?? trimmed.match(/^cd$/);
  if (!cdMatch) return false;

  const arg = (cdMatch[1] ?? "").split(/[ \t]*&&|;|\n/)[0].trim();
  const target = expandCdPath(arg, cwd);
  const normalizedTarget = normalize(resolve(target));
  const normalizedCwd = normalize(resolve(cwd));
  return (
    normalizedTarget === normalizedCwd ||
    normalizedTarget.startsWith(normalizedCwd + "/")
  );
}

function expandCdPath(arg: string, cwd: string): string {
  if (arg === "") return homedir();
  if (arg.startsWith("~")) {
    return resolve(homedir(), arg.slice(1).replace(/^\/?/, "./"));
  }
  return resolve(cwd, arg);
}

export function resolveWorkspacePath(inputPath: string, cwd: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/"))
    return resolve(homedir(), "." + inputPath.slice(1));
  if (isAbsolute(inputPath)) return resolve(inputPath);
  return resolve(cwd, inputPath);
}

/**
 * True when `target` is `root` itself or inside it. Symlink-resolving: both
 * paths are realpath'ed, so a symlink inside the workspace that points
 * OUTSIDE does not count as within-workspace. When realpath fails (e.g.
 * the target does not exist yet — a new-file write), fall back to the
 * lexical comparison of the resolved paths.
 */
export function isWithinWorkspace(root: string, target: string): boolean {
  const lexicalRoot = resolve(root);
  const lexicalTarget = resolve(target);
  const within = (r: string, t: string) => {
    const rel = relative(r, t);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  try {
    return within(realpathSync(lexicalRoot), realpathSync(lexicalTarget));
  } catch {
    // A missing path (not-yet-existing write target) makes realpathSync
    // throw — the lexical comparison keeps new-file writes working.
    return within(lexicalRoot, lexicalTarget);
  }
}

export function hasParentTraversal(value: string): boolean {
  return value.split(/[\\/]+/).includes("..");
}

function isWithinDefaultAllowedTmp(target: string): boolean {
  return isWithinWorkspace(
    normalize(resolve(tmpdir())),
    normalize(resolve(target)),
  );
}

function isTrustedToolTempFilePath(target: string): boolean {
  const normalizedTarget = normalize(resolve(target));
  const normalizedTmpDir = normalize(resolve(tmpdir()));
  if (!isWithinWorkspace(normalizedTmpDir, normalizedTarget)) return false;
  const fileName = basename(normalizedTarget);
  return /^pi-bash-[^.]+\.log$/i.test(fileName);
}

function isTrustedToolTempGlob(base: string, pattern: string): boolean {
  const normalizedBase = normalize(resolve(base));
  const normalizedTmpDir = normalize(resolve(tmpdir()));
  if (normalizedBase !== normalizedTmpDir) return false;
  return /^pi-bash-.*\.log$/i.test(pattern) && !hasParentTraversal(pattern);
}

function isWithinUserSkillsRoot(target: string): boolean {
  const root =
    process.env.LITTLE_CODER_USER_SKILLS_DIR ||
    join(homedir(), ".pi", "skills");
  return isWithinWorkspace(
    normalize(resolve(root)),
    normalize(resolve(target)),
  );
}

export function getExternalWorkspaceAccess(
  toolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string,
): ExternalAccessRequest | null {
  if (!input || typeof input !== "object") return null;

  if (toolName === "read") {
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = resolveWorkspacePath(path, cwd);
    if (
      isWithinDefaultAllowedTmp(resolved) ||
      isTrustedToolTempFilePath(resolved) ||
      isWithinUserSkillsRoot(resolved)
    )
      return null;
    return isWithinWorkspace(cwd, resolved) ? null : { summary: resolved };
  }

  if (toolName === "edit") {
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = resolveWorkspacePath(path, cwd);
    if (isWithinDefaultAllowedTmp(resolved) || isWithinUserSkillsRoot(resolved))
      return null;
    return isWithinWorkspace(cwd, resolved) ? null : { summary: resolved };
  }

  if (toolName === "write" || toolName === "delete") {
    // delete mirrors write exactly: same dual path keys, same
    // normalizeWritePath /bare → cwd rewrite, same tmp/skills exceptions,
    // same realpath-based workspace check.
    const path = getToolPath(input);
    if (!path) return null;
    const resolved = normalizeWritePath(path, cwd).path;
    if (isWithinDefaultAllowedTmp(resolved) || isWithinUserSkillsRoot(resolved))
      return null;
    return isWithinWorkspace(cwd, resolved) ? null : { summary: resolved };
  }

  if (toolName === "grep") {
    // Directory tools fall back to "." (cwd) when no path key is given —
    // the ?? here is that fallback, not part of the getToolPath contract.
    const baseInput = getToolPath(input) ?? ".";
    const base = resolveWorkspacePath(baseInput, cwd);
    if (isWithinDefaultAllowedTmp(base) || isWithinUserSkillsRoot(base))
      return null;
    return isWithinWorkspace(cwd, base) ? null : { summary: base };
  }

  if (toolName === "findRead") {
    const baseInput = getToolPath(input) ?? ".";
    const base = resolveWorkspacePath(baseInput, cwd);
    const pattern = typeof input.pattern === "string" ? input.pattern : "";
    if (
      isWithinDefaultAllowedTmp(base) ||
      isTrustedToolTempGlob(base, pattern) ||
      isWithinUserSkillsRoot(base)
    )
      return null;
    if (!isWithinWorkspace(cwd, base)) return { summary: base };
    if (pattern && hasParentTraversal(pattern)) {
      return { summary: `${base} (pattern escapes base: ${pattern})` };
    }
  }

  return null;
}

/**
 * Ring the attention bell (+ optional audio) for an interactive prompt —
 * the SAME audio-clues cue that fires for ask_user (which is on the
 * concurrency user-wait list), so a 'Dangerous Command, Execute?' prompt
 * gets exactly the same notification as an ask_user question. Fails safe:
 * audio must never break the gate.
 */
function playAttentionCue(cwd: string, ctx: ExtensionContext): void {
  try {
    if (ctx.mode !== "tui") return;
    playCue("attention", readAudioCluesSettings(cwd), ctx);
  } catch (err) {
    console.debug(
      `[permission-gate] attention cue failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ───────────────────────────────────────────────────────────────────────
// dangerous_tool: the execution channel for commands the sandbox gate
// denied.
//
// The block reason for a denied bash call tells the agent to call THIS
// tool with the same command. The tool prompts the user ('Dangerous
// Command, Execute?') and, on approval, executes the command with pi's
// standard local shell operations (same shell/env semantics as the bash
// tool) and returns the output. It is on the concurrency user-wait list
// (DEFAULT_USER_WAIT_TOOLS), so while the prompt is up the process
// releases its session slot AND audio-clues plays the attention cue — the
// same bell + audio the ask_user tool gets. It is also excluded from the
// tool-call timeout (tool-timeout's human-wait exclusion): the wait is
// for a human, not for CPU. The EXECUTION phase after approval is still
// bounded (DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC) — the exclusion only
// covers the human wait.

/**
 * Default cap on the EXECUTION phase of an approved dangerous_tool call
 * (seconds). The human wait (the confirm prompt) is unbounded BY design
 * (user-wait: slot released, tool-timeout excluded), but once approved the
 * command runs like a bash call — and bash calls are bounded
 * (tool-timeout's 30-minute default). dangerous_tool is on tool-timeout's
 * exclusion list, so its name-based exemption covers the WHOLE call;
 * without this cap an approved `sleep infinity` would hang with nothing
 * left to abort it. A per-call `timeout` param still shortens/extends it.
 */
export const DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC = 30 * 60;

/**
 * ops.exec's timeout unit is SECONDS (pi's own bash tool passes its
 * "Timeout in seconds" param straight through); its internal ceiling is
 * the ms timer's 2_147_483_647 ms expressed in seconds (2147.483647) —
 * clamped to the same value so a huge user value never trips ops.exec's
 * "Invalid timeout: maximum is …" throw.
 */
const MAX_DANGEROUS_EXEC_TIMEOUT_SEC = 2_147_483_647 / 1000;

/** Live output-update throttle for onUpdate (identical to the bash tool). */
const DANGEROUS_UPDATE_THROTTLE_MS = 100;

// One local shell-operations instance per resolved shellPath (default: a
// shared singleton). createLocalBashOperations does no I/O at creation,
// but re-creating it per call would defeat the per-shell caching of pi's
// shell-config resolution.
const dangerousBashOpsByShell = new Map<string, BashOperations>();

function getDangerousBashOps(shellPath?: string): BashOperations {
  const key = shellPath ?? "";
  let ops = dangerousBashOpsByShell.get(key);
  if (!ops) {
    ops = createLocalBashOperations(shellPath ? { shellPath } : undefined);
    dangerousBashOpsByShell.set(key, ops);
  }
  return ops;
}

/**
 * Build the same spawn environment the built-in bash tool uses (pi's
 * resolveSpawnContext): the process env with pi's bin dir prepended to
 * PATH (the getShellEnv equivalent), plus the PI_* session metadata
 * (exposeSessionEnvironment defaults to true for the bash tool).
 * Inherited PI_* values are deleted first — a stale value from a parent
 * process must not masquerade as THIS session's identity. Best-effort:
 * missing session metadata just runs the command without it.
 */
function buildDangerousEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const binDir = join(getAgentDir(), "bin");
  const pathKey =
    Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [pathKey]: pathEntries.includes(binDir)
      ? currentPath
      : [binDir, currentPath].filter(Boolean).join(delimiter),
  };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  try {
    const sm = ctx.sessionManager;
    const sessionId = sm?.getSessionId?.();
    if (typeof sessionId === "string" && sessionId !== "")
      env.PI_SESSION_ID = sessionId;
    const sessionFile = sm?.getSessionFile?.();
    if (typeof sessionFile === "string" && sessionFile !== "")
      env.PI_SESSION_FILE = sessionFile;
    const model = ctx.model as { provider?: string; id?: string } | undefined;
    if (model?.provider) env.PI_PROVIDER = model.provider;
    if (model?.id) env.PI_MODEL = model.id;
    if (typeof ctx.thinkingLevel === "string")
      env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  } catch {
    // session metadata is best-effort — the command runs without it
  }
  return env;
}

/**
 * Execute an approved command with pi's local shell operations and shape
 * the result EXACTLY like the bash tool does:
 *   - bounded memory (the bash tool's OutputAccumulator — rolling tail +
 *     overflow-to-/tmp persistence, not an unbounded in-memory buffer);
 *   - the SAME `bash_max_output_bytes` limit the bash tool uses
 *     (/bash-limit), with the same tail-truncation footers;
 *   - the user's pi settings shellPath + shellCommandPrefix (the built-in
 *     bash tool honors both; dangerous_tool now honors both too);
 *   - the same spawn env (process env + pi bin dir on PATH + PI_* session
 *     metadata — see buildDangerousEnv);
 *   - a default execution-phase timeout (DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC)
 *     with a per-call override, and the same "Command aborted" /
 *     "Command timed out after N seconds" / "Command exited with code N"
 *     error shapes.
 */
async function executeApprovedBash(
  command: string,
  cwd: string,
  timeoutSec: number | undefined,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  onUpdate?: (partial: {
    content: { type: "text"; text: string }[];
    details?: { truncation?: unknown; fullOutputPath?: string };
  }) => void,
): Promise<{
  content: { type: "text"; text: string }[];
  details: { truncation?: unknown; fullOutputPath?: string };
  isError?: boolean;
}> {
  let maxBytes = BASH_MAX_BYTES_DEFAULT;
  try {
    maxBytes = resolveBashMaxBytes(cwd);
  } catch {
    // keep the default limit — the output must still be bounded
  }
  const output = new OutputAccumulator({
    maxLines: DEFAULT_MAX_LINES,
    maxBytes,
    tempFilePrefix: "pi-bash",
  });

  // Shell/env parity with the built-in bash tool: the user's pi-settings
  // shellPath + shellCommandPrefix (project beats global, like pi's
  // settings manager) — a stock shell when neither is configured.
  let shellPath: string | undefined;
  let commandPrefix: string | undefined;
  try {
    const shellSettings = readShellSettings(cwd);
    shellPath = shellSettings.shellPath;
    commandPrefix = shellSettings.shellCommandPrefix;
  } catch {
    // stock shell — a settings hiccup must not block an approved command
  }
  const resolvedCommand =
    typeof commandPrefix === "string" && commandPrefix !== ""
      ? `${commandPrefix}\n${command}`
      : command;

  // The timeout param is in SECONDS (ops.exec's unit — pi's own bash tool
  // passes it through). Reject ≤0/non-finite here with a clear message
  // instead of surfacing ops.exec's "Invalid timeout" from the
  // exec-error branch, and clamp the huge-value ceiling.
  let execTimeout: number;
  if (timeoutSec !== undefined) {
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      return {
        content: [
          {
            type: "text",
            text: `Error: timeout must be a finite number of seconds > 0 (got ${timeoutSec})`,
          },
        ],
        details: {},
        isError: true,
      };
    }
    execTimeout = Math.min(timeoutSec, MAX_DANGEROUS_EXEC_TIMEOUT_SEC);
  } else {
    execTimeout = DEFAULT_DANGEROUS_EXEC_TIMEOUT_SEC;
  }

  // Live output updates (throttled, like the bash tool): while the command
  // runs the TUI shows streaming output instead of a frozen pane.
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let updateDirty = false;
  let lastUpdateAt = 0;
  const emitOutputUpdate = () => {
    if (!onUpdate || !updateDirty) return;
    updateDirty = false;
    lastUpdateAt = Date.now();
    const snapshot = output.snapshot({ persistIfTruncated: true });
    onUpdate({
      content: [{ type: "text", text: snapshot.content || "" }],
      details: {
        truncation: snapshot.truncation.truncated
          ? snapshot.truncation
          : undefined,
        fullOutputPath: snapshot.fullOutputPath,
      },
    });
  };
  const clearUpdateTimer = () => {
    if (updateTimer) {
      clearTimeout(updateTimer);
      updateTimer = undefined;
    }
  };
  const scheduleOutputUpdate = () => {
    if (!onUpdate) return;
    updateDirty = true;
    const delay = DANGEROUS_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
    if (delay <= 0) {
      clearUpdateTimer();
      emitOutputUpdate();
      return;
    }
    updateTimer ??= setTimeout(() => {
      updateTimer = undefined;
      emitOutputUpdate();
    }, delay);
  };
  if (onUpdate) onUpdate({ content: [], details: undefined });

  const finishOutput = async (): Promise<OutputSnapshot> => {
    output.finish();
    clearUpdateTimer();
    emitOutputUpdate();
    const snapshot = output.snapshot({ persistIfTruncated: true });
    await output.closeTempFile();
    return snapshot;
  };

  const formatOutput = (
    snapshot: OutputSnapshot,
    emptyText = "(no output)",
  ): {
    text: string;
    details: { truncation?: unknown; fullOutputPath?: string };
  } => {
    const truncation = snapshot.truncation;
    let text = snapshot.content || emptyText;
    let details: { truncation?: unknown; fullOutputPath?: string };
    if (truncation.truncated) {
      details = { truncation, fullOutputPath: snapshot.fullOutputPath };
      const startLine = truncation.totalLines - truncation.outputLines + 1;
      const endLine = truncation.totalLines;
      if (truncation.lastLinePartial) {
        const lastLineSize = formatSize(output.getLastLineBytes());
        text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${snapshot.fullOutputPath}]`;
      } else if (truncation.truncatedBy === "lines") {
        text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${snapshot.fullOutputPath}]`;
      } else {
        text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(truncation.maxBytes)} limit). Full output: ${snapshot.fullOutputPath}]`;
      }
    } else {
      details = { fullOutputPath: snapshot.fullOutputPath };
    }
    return { text, details };
  };

  const appendStatus = (text: string, status: string) =>
    `${text ? `${text}\n\n` : ""}${status}`;

  let execError: unknown;
  let exitCode: number | null = null;
  try {
    const result = await getDangerousBashOps(shellPath).exec(
      resolvedCommand,
      cwd,
      {
        onData: (data) => {
          output.append(data);
          scheduleOutputUpdate();
        },
        signal,
        timeout: execTimeout,
        env: buildDangerousEnv(ctx),
      },
    );
    exitCode = result.exitCode;
  } catch (err) {
    execError = err;
  } finally {
    clearUpdateTimer();
  }

  const snapshot = await finishOutput();
  if (execError) {
    const msg =
      execError instanceof Error ? execError.message : String(execError);
    let status = msg;
    if (msg === "aborted") status = "Command aborted";
    else if (msg.startsWith("timeout:"))
      status = `Command timed out after ${msg.split(":")[1]} seconds`;
    const { text: outText, details } = formatOutput(snapshot, "");
    return {
      content: [{ type: "text", text: appendStatus(outText, status) }],
      details,
      isError: true,
    };
  }
  const { text: outputText, details } = formatOutput(snapshot);
  if (exitCode !== null && exitCode !== 0) {
    return {
      content: [
        {
          type: "text",
          text: appendStatus(
            outputText === "(no output)" ? "" : outputText,
            `Command exited with code ${exitCode}`,
          ),
        },
      ],
      details,
      isError: true,
    };
  }
  return { content: [{ type: "text", text: outputText }], details };
}

export default function (pi: ExtensionAPI) {
  let config: WorkspaceBoundaryConfig = { ...DEFAULT_CONFIG };
  let configLoadPromise: Promise<void> | null = null;
  // One-time "non-default sandbox policies" notice: at most one per session
  // (session_start resets it). Set only when a policy actually differs from
  // the defaults, so stock sessions stay quiet.
  let sandboxPoliciesNotified = false;
  // One-time "non-default security policies" notice (paths / prefix
  // policies / session blanket): at most one per session (session_start
  // resets it), fires when a non-default policy is actually active.
  let securityPoliciesNotified = false;

  // ── Session-scoped sandbox overrides (/sandbox-session) ──────────────
  // Per-session, NOT persisted to settings: for the session that set them
  // they sit ABOVE every other precedence level (env vars, trusted
  // project settings, global settings, defaults) and vanish with the
  // session. They live in the shared file-backed session store
  // (<agentDir>/security-session/<id>.json via security-session.mjs) so
  // /security and /insecure-session can show and manage the SAME values;
  // cleared on session_shutdown. A forked/resumed session has a
  // different id, so it inherits none of them.
  // (The old in-memory Map was replaced by the store — same semantics,
  // now visible to the security extension.)
  const sessionIdOf = (ctx: unknown): string | null => {
    try {
      const sm = (
        ctx as {
          sessionManager?: { getSessionId?: () => unknown } | null;
        } | null
      )?.sessionManager;
      const id = sm?.getSessionId?.();
      return typeof id === "string" && id !== "" ? id : null;
    } catch {
      return null;
    }
  };
  const effectiveSandbox = (
    cwd: string,
    sessionId: string | null,
  ): SandboxPolicyResolution => {
    const base = resolveSandboxPoliciesDetailedCached(cwd);
    // Session overrides are a FRESH store read per call (unmemoized —
    // one small file read per decision batch, same stance as the
    // sandbox resolution's freshness memo).
    const o = sessionId ? readSecuritySessionOverrides(sessionId) : null;
    if (!o) return base;
    const policies = { ...base.policies };
    const sources = { ...base.sources };
    for (const scope of SANDBOX_SCOPES) {
      const v = parseSecurityPolicy(o[scope]);
      if (v) {
        policies[scope] = v;
        sources[scope] = "session";
      }
    }
    return { policies, sources };
  };

  /**
   * One-line status of the effective policies with per-scope sources, used
   * by the /sandbox and /sandbox-session views (single implementation, so
   * the two views can never drift).
   */
  const sandboxStatusLine = (cwd: string, sessionId: string | null): string => {
    const res = effectiveSandbox(cwd, sessionId);
    const sourceLabel = (scope: SandboxScope): string => {
      switch (res.sources[scope]) {
        case "session":
          return "session";
        case "env":
          return `env ${SANDBOX_ENV[scope]}`;
        case "project":
          return "project .pi/settings.json";
        case "global":
          return "global settings";
        case "pkg":
          return "pkg .pi/settings.json";
        default:
          return "default";
      }
    };
    return (
      `python=${res.policies.python} [${sourceLabel("python")}], ` +
      `typescript=${res.policies.typescript} [${sourceLabel("typescript")}], ` +
      `dangerous=${res.policies.dangerous} [${sourceLabel("dangerous")}]`
    );
  };

  // ── dangerous_tool: the user-confirmed execution channel for denied ──
  // bash commands. Registered unconditionally (it is the escape hatch the
  // gate's block reasons point at); the per-call confirmation inside
  // execute() is the actual gate — the tool itself is not subject to the
  // bash gate (which only inspects bash tool calls).
  pi.registerTool({
    name: "dangerous_tool",
    label: "dangerous_tool",
    description:
      "Run a bash command that the sandbox gate (SAFE_PREFIXES allowlist) denied. " +
      "Prompts the user with 'Dangerous Command, Execute?', offering 'Yes' (run once), " +
      "'For this Session' (run once AND remember — the same command then runs without " +
      "re-approval for the rest of the session), or 'No' (deny). If approved, executes " +
      "the command in the working directory (with the same shell/env semantics as the " +
      "bash tool) and returns its output (truncated like the bash tool). Execution is " +
      "capped at 30 minutes unless a shorter timeout is given. " +
      "When the bash tool is blocked, re-run the same command here — do not use ask_user " +
      "to request execution (ask_user cannot run commands).",
    promptSnippet: "Run a sandbox-denied bash command after user confirmation",
    promptGuidelines: [
      "If the bash tool is blocked by the sandbox/whitelist, call dangerous_tool with the same command (and timeout) instead of asking the user via ask_user.",
    ],
    parameters: Type.Object({
      command: Type.String({
        description: "The exact bash command to execute",
      }),
      timeout: Type.Optional(
        Type.Number({
          description: "Timeout in seconds (optional)",
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(
      toolCallId: string,
      params: { command?: unknown; timeout?: unknown },
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ) {
      const command =
        typeof params?.command === "string" ? params.command.trim() : "";
      const timeout =
        typeof params?.timeout === "number" && Number.isFinite(params.timeout)
          ? params.timeout
          : undefined;
      if (!command) {
        return {
          content: [{ type: "text", text: "Error: command is required" }],
          details: {},
          isError: true,
        };
      }
      if (!ctx.hasUI) {
        return {
          content: [
            {
              type: "text",
              text: "Error: no UI available to confirm — dangerous_tool only executes when a user can approve it (headless). The command was NOT executed.",
            },
          ],
          details: {},
          isError: true,
        };
      }
      const sessionId = sessionIdOf(ctx);
      const onProgress =
        typeof onUpdate === "function"
          ? (u: {
              content: { type: "text"; text: string }[];
              details?: { truncation?: unknown; fullOutputPath?: string };
            }) => (onUpdate as (u: unknown) => void)(u)
          : undefined;
      // "For this Session" recall: an earlier "For this Session" approval
      // lives in the shared per-session store as a session prefix-policy
      // "allow" entry (visible in /security and /insecure-session, cleared
      // on session shutdown). Re-run WITHOUT re-prompting ONLY when the
      // command splits cleanly (no forbidden operator, no empty segment —
      // the same scan the gate runs, after stripping the safe stderr
      // redirects) AND every segment is an explicit "For this Session"
      // approval (a session "allow" that word-boundary-matches that
      // segment). This keeps the escape channel no looser than the bash
      // gate: `X && <unapproved tail>` is two segments and the unapproved
      // <tail> fails, so it still prompts — and an allowlisted-but-not-
      // approved command also still prompts (only commands the user
      // approved "For this Session" recall). (A per-prefix "deny" never
      // reaches here in practice — the security extension blocks denied
      // prefixes on this channel BEFORE execute() runs — and
      // recallCoversSegment returns false for deny/ask anyway, so deny
      // beats the escape hatch either way.)
      if (sessionId) {
        const views = loadSecurityViews(ctx.cwd, sessionId);
        const prefixPolicyFor = (segment: string): PrefixPolicyResult | null =>
          effectivePrefixPolicyForSources(segment, views.prefixSources);
        const scan = scanBashSegmentsDetailed(
          stripSafeStderrRedirects(command),
        );
        if (
          scan.kind === "segments" &&
          scan.segments.every((segment) =>
            recallCoversSegment(segment, prefixPolicyFor),
          )
        ) {
          return executeApprovedBash(
            command,
            ctx.cwd,
            timeout,
            signal,
            ctx,
            onProgress,
          );
        }
      }
      // Publish that THIS call is now blocked on a human (the human-wait
      // marker, keyed by the in-flight toolCallId): the tool-timeout
      // extension re-arms its wall-clock timer on top of it, and the
      // concurrency extension releases the session slot for the duration —
      // the same user-wait treatment as ask_user. ALWAYS cleared in the
      // finally: a rejected/cancelled prompt must never leave a stale wait
      // behind.
      const waitId =
        toolCallId !== "" ? toolCallId : `dangerous-tool-${Date.now()}`;
      beginHumanWait(waitId);
      let choice: string | undefined;
      try {
        // One approval language (same title as the gate's ask prompt, the
        // body is the command alone), plus a third option: "For this
        // Session" stores this exact command in the per-session store so
        // it runs un-prompted for the rest of the session (a forked/
        // resumed session has a different id and inherits none of it).
        choice = await ctx.ui.select(
          `Dangerous Command, Execute?\n$ ${command}`,
          ["Yes", "For this Session", "No"],
        );
      } catch {
        choice = undefined; // a cancelled/rejected select fails closed
      } finally {
        endHumanWait(waitId);
      }
      const approved = choice === "Yes" || choice === "For this Session";
      if (!approved) {
        return {
          content: [
            {
              type: "text",
              text: "User denied execution of this command. Do not retry the same command; choose a different approach or ask the user how to proceed.",
            },
          ],
          details: {},
          isError: true,
        };
      }
      if (choice === "For this Session") {
        const saved =
          sessionId !== null &&
          writeSecuritySessionOverrides(sessionId, {
            prefixes: { [command]: "allow" },
          });
        if (saved)
          ctx.ui.notify(
            `Allowed for this session: "${command}" — the same command runs without re-approval until the session ends (/security shows the entry)`,
            "info",
          );
        else
          ctx.ui.notify(
            `"For this Session" could not be saved — the command ran this once, but the next run will re-prompt`,
            "warning",
          );
      }
      return executeApprovedBash(
        command,
        ctx.cwd,
        timeout,
        signal,
        ctx,
        onProgress,
      );
    },
  });

  const ensureConfigLoaded = async () => {
    if (!configLoadPromise) {
      configLoadPromise = (async () => {
        config = await loadConfig();
      })();
    }
    await configLoadPromise;
  };

  const setExternalFilePolicy = async (policy: ExternalFilePolicy) => {
    config.externalFilePolicy = policy;
    await saveConfig(config);
  };

  pi.registerCommand("workspace-permissions", {
    description: "Show or set external file access policy (deny, ask, accept)",
    handler: async (args, ctx) => {
      await ensureConfigLoaded();
      // pi passes the raw argument STRING (not an array) — take the first
      // whitespace-separated token.
      const arg = (typeof args === "string" ? args : String(args ?? ""))
        .trim()
        .split(/\s+/)[0]
        ?.toLowerCase();
      if (arg === "deny" || arg === "ask" || arg === "accept") {
        await setExternalFilePolicy(arg);
        if (ctx.hasUI)
          ctx.ui.notify(`External file access policy set to '${arg}'.`, "info");
        return;
      }
      if (!ctx.hasUI) return;
      const choice = await ctx.ui.select(
        "External file access policy",
        POLICY_OPTIONS.map(
          (p) => `${p}${p === config.externalFilePolicy ? " (current)" : ""}`,
        ),
      );
      if (!choice) return;
      const selected = choice.split(" ")[0] as ExternalFilePolicy;
      await setExternalFilePolicy(selected);
      ctx.ui.notify(
        `External file access policy set to '${selected}'.`,
        "info",
      );
    },
  });

  pi.registerCommand("allow", {
    description:
      "Allow a bash command prefix (saves to your user settings.json; takes effect immediately). Scoped to the current repo by default — add --global to allow it in every repo. /allow --reload discards the session-cached allowlist without writing anything",
    handler: async (args, ctx) => {
      // Pure cache invalidation: a hand edit to a settings file takes effect
      // on the next tool call without a session restart and without any
      // write (no-op when nothing is cached).
      if ((args ?? "").trim() === "--reload") {
        clearBashAllowCache();
        if (ctx.hasUI) ctx.ui.notify("bash allowlist reloaded", "info");
        return;
      }
      const { command, global } = splitGlobalFlag(args);
      const where = global ? "globally (all repos)" : "for this repo";
      const res = await allowBashPrefix(command, ctx.cwd, global);
      if (!ctx.hasUI) return;
      if (!res.ok) {
        ctx.ui.notify(
          res.error === "empty"
            ? "Usage: /allow <command> [--global]  — e.g. /allow make test"
            : `/allow failed: ${res.error}`,
          "error",
        );
        return;
      }
      ctx.ui.notify(
        res.added
          ? `Allowed "${res.prefix.trim()}" ${where} (saved to ${res.path}, active now).${res.quotesStripped ? " (surrounding quotes removed)" : ""}`
          : `"${res.prefix.trim()}" is already allowed ${where}.`,
        "info",
      );
    },
  });

  pi.registerCommand("deny", {
    description:
      "Remove a bash command prefix from your allow list (built-in safe prefixes can't be removed). Scoped to the current repo by default — add --global to remove it from every repo. /deny --reload discards the session-cached allowlist without writing anything",
    handler: async (args, ctx) => {
      // Pure cache invalidation (see /allow --reload): no settings write.
      if ((args ?? "").trim() === "--reload") {
        clearBashAllowCache();
        if (ctx.hasUI) ctx.ui.notify("bash allowlist reloaded", "info");
        return;
      }
      const { command, global } = splitGlobalFlag(args);
      const where = global ? "globally (all repos)" : "for this repo";
      const listNoun = global ? "the global list" : "this repo's allow list";
      const res = await denyBashPrefix(command, ctx.cwd, global);
      if (!ctx.hasUI) return;
      if (!res.ok) {
        ctx.ui.notify(
          res.error === "empty"
            ? "Usage: /deny <command> [--global]  — e.g. /deny make test"
            : `/deny failed: ${res.error}`,
          "error",
        );
        return;
      }
      if (!res.removed) {
        const suffix = res.stillAllowedVia
          ? ` It is still allowed via ${res.stillAllowedVia}.`
          : "";
        ctx.ui.notify(
          `"${res.prefix.trim()}" was not in ${listNoun} (nothing to remove).${suffix}`,
          "info",
        );
        return;
      }
      if (res.stillAllowedVia) {
        ctx.ui.notify(
          `Removed "${res.prefix.trim()}" from ${listNoun}, but it is still allowed via ${res.stillAllowedVia} — /deny only edits your settings-file entries.`,
          "info",
        );
      } else {
        ctx.ui.notify(
          `Denied "${res.prefix.trim()}" ${where} (saved to ${res.path}, active now).`,
          "info",
        );
      }
    },
  });

  pi.registerCommand("sandbox", {
    description:
      "Sandbox policies for bash commands: /sandbox — show the effective policies; " +
      "/sandbox <python|typescript|dangerous> <allow|deny|ask> — set one (persists to the global " +
      "settings file; a trusted repo's .pi/settings.json `little_coder.sandbox` may override it; " +
      "LITTLE_CODER_SANDBOX_PYTHON/_TYPESCRIPT/_DANGEROUS env vars take precedence; " +
      "/sandbox-session sets a session-only override that beats all of these). " +
      "python/typescript gate the whitelisted python (python/python3/pytest) and TS " +
      "(tsc/jest + TS diagnostics) commands; dangerous gates everything else the " +
      "SAFE_PREFIXES allowlist does not pre-approve. allow = pre-approved, deny = block " +
      "with a dangerous_tool hint, ask = 'Dangerous Command, Execute?' prompt (bell).",
    handler: async (args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ) => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);

      if (parts.length === 0) {
        // Status view: effective policies + where each one comes from
        // (shared sandboxStatusLine — the single source of truth for this
        // line, also used by /sandbox-session).
        const sessionId = sessionIdOf(ctx);
        notify(
          `sandbox policies: ${sandboxStatusLine(cwd, sessionId)}. ` +
            `Set with /sandbox <python|typescript|dangerous> <allow|deny|ask> (persisted) ` +
            `or /sandbox-session <python|typescript|dangerous> <allow|deny|ask> (this session only).`,
        );
        return;
      }

      const [scope, value] = parts;
      const parsedScope = (SANDBOX_SCOPES as readonly string[]).includes(scope)
        ? (scope as SandboxScope)
        : null;
      const parsedPolicy = parseSandboxPolicy(value);
      if (parts.length !== 2 || !parsedScope || !parsedPolicy) {
        notify(
          "Usage: /sandbox — show policies; /sandbox <python|typescript|dangerous> <allow|deny|ask> — set a policy",
          "error",
        );
        return;
      }
      const result = await updateGlobalSettings((doc) => {
        const lc = doc.little_coder;
        if (!lc || typeof lc !== "object" || Array.isArray(lc))
          doc.little_coder = {};
        const nsDoc = doc.little_coder as Record<string, unknown>;
        const sandbox = nsDoc["sandbox"];
        if (!sandbox || typeof sandbox !== "object" || Array.isArray(sandbox))
          nsDoc["sandbox"] = {};
        (nsDoc["sandbox"] as Record<string, unknown>)[parsedScope] =
          parsedPolicy;
      });
      if (!result.ok) {
        notify(
          `failed to persist sandbox policy: ${result.error ?? "unknown error"}`,
          "error",
        );
        return;
      }
      notify(
        `sandbox ${parsedScope} policy = ${parsedPolicy} (persisted to ${result.path}, active immediately)`,
      );
    },
  });

  pi.registerCommand("sandbox-session", {
    description:
      "Session-scoped sandbox policies (this session only — stored in the " +
      "per-session override store, cleared on session end, never written to " +
      "settings files; they beat env vars/settings for this session): " +
      "/sandbox-session — show the effective policies + session overrides; " +
      "/sandbox-session <python|typescript|dangerous> <allow|deny|ask> — override " +
      "one scope for this session; /sandbox-session <python|typescript|dangerous> " +
      "default — remove the override (fall back to env/settings/default); " +
      "/sandbox-session reset — clear all session overrides.",
    handler: async (args, ctx) => {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const sessionId = sessionIdOf(ctx);
      const notify = (
        text: string,
        level: "info" | "warning" | "error" = "info",
      ) => {
        if (ctx?.hasUI) ctx.ui.notify(text, level);
      };
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const overrides = sessionId
        ? readSecuritySessionOverrides(sessionId)
        : null;

      if (parts.length === 0) {
        // Status view: same effective-policies line as /sandbox (shared
        // sandboxStatusLine — session overrides show as [session] sources),
        // with an explicit note about what is session-scoped.
        const active = overrides
          ? SANDBOX_SCOPES.filter((s) => overrides[s] !== undefined)
          : [];
        const overrideNote =
          active.length > 0
            ? `session overrides active: ${active
                .map((s) => `${s}=${overrides![s]}`)
                .join(", ")}; `
            : "no session overrides — ";
        notify(
          `sandbox-session: ${overrideNote}effective policies: ` +
            `${sandboxStatusLine(cwd, sessionId)}. ` +
            `Session-scoped only (this session — never written to settings files); ` +
            `/sandbox-session reset clears them.`,
        );
        return;
      }

      if (parts.length === 1 && parts[0] === "reset") {
        if (!sessionId) {
          notify(
            "session overrides unavailable (no session id on this context) — nothing to reset",
          );
          return;
        }
        if (
          !writeSecuritySessionOverrides(sessionId, {
            python: null,
            typescript: null,
            dangerous: null,
          })
        ) {
          notify(
            "sandbox-session reset failed (could not write the session override store)",
            "error",
          );
          return;
        }
        notify("sandbox-session: all session overrides cleared (this session)");
        return;
      }

      const [scope, value] = parts;
      const parsedScope = (SANDBOX_SCOPES as readonly string[]).includes(scope)
        ? (scope as SandboxScope)
        : null;
      const usage =
        "Usage: /sandbox-session — show; /sandbox-session <python|typescript|dangerous> <allow|deny|ask|default> — set/clear for this session; /sandbox-session reset — clear all";
      if (parts.length !== 2 || !parsedScope) {
        notify(usage, "error");
        return;
      }
      if (!sessionId) {
        notify(
          "cannot set session-scoped overrides (no session id on this context) — use /sandbox to persist",
          "error",
        );
        return;
      }

      if (value === "default") {
        if (
          !writeSecuritySessionOverrides(sessionId, {
            [parsedScope]: null,
          })
        ) {
          notify(
            `sandbox-session ${parsedScope} default failed (could not write the session override store)`,
            "error",
          );
          return;
        }
        notify(
          `sandbox-session ${parsedScope} = default (override removed; falls back to env/settings/default)`,
        );
        return;
      }
      const parsedPolicy = parseSandboxPolicy(value);
      if (!parsedPolicy) {
        notify(usage, "error");
        return;
      }
      if (
        !writeSecuritySessionOverrides(sessionId, {
          [parsedScope]: parsedPolicy,
        })
      ) {
        notify(
          `sandbox-session ${parsedScope} set failed (could not write the session override store)`,
          "error",
        );
        return;
      }
      notify(
        `sandbox-session ${parsedScope} = ${parsedPolicy} (this session only — never written to settings files; /sandbox-session ${parsedScope} default to remove)`,
      );
    },
  });

  pi.on("session_shutdown", (_event, ctx: ExtensionContext) => {
    // Session-scoped state dies with the session: the (file-backed)
    // sandbox session overrides plus any gate-approval marker leftovers
    // (idempotent — the security extension sweeps the same things).
    const id = sessionIdOf(ctx);
    clearSecuritySessionOverrides(id);
    sweepSecurityApprovalDir();
  });

  pi.on("session_start", async (_event, ctx) => {
    await ensureConfigLoaded();
    const cwd = ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    // One-time bash_allow → security.prefixes migration BEFORE the
    // allowlist cache loads (see the migration block). A failed write
    // flips the session to the legacy read (fail-safe — no silently
    // dropped allows) and is noticed once in the tool_call handler.
    try {
      const outcome = await migrateBashAllowToSecurityPrefixes(cwd);
      if (
        outcome.failed.length > 0 &&
        ctx?.hasUI &&
        typeof ctx?.ui?.notify === "function"
      )
        ctx.ui.notify(
          `security prefix migration: ${outcome.failed.join(", ")} failed — keeping the legacy bash_allow allowlist for this session (no allows dropped)`,
          "warning",
        );
    } catch {
      /* the fail-safe fallback flag is set inside the migration itself */
    }
    // The settings-file allowlist is CACHED per session (keyed on the
    // canonical repo path, unbounded — see the cache comment at the top);
    // it re-reads on session_start,
    // after /allow|/deny, and after /allow --reload — a mid-session
    // settings.json edit applies on the next /allow|/deny, --reload, or
    // the next session (deliberate: keeps the one-time notice flags
    // stable).
    clearBashAllowCache();
    sandboxPoliciesNotified = false; // one notice per session
    securityPoliciesNotified = false; // one notice per session
    ensureBashAllowLoaded(cwd);
  });

  pi.on("tool_call", async (event, ctx: ExtensionContext) => {
    await ensureConfigLoaded();
    ensureBashAllowLoaded(ctx.cwd);
    const mode = getPermissionMode();
    // Single structural cast for the pi tool_call event (avoids repeated
    // `any` casts): toolName is always present on a tool_call; input/args
    // carry the tool's arguments (an object with command/path/file_path/…).
    const ev = event as {
      toolName: string;
      toolCallId?: string;
      input?: Record<string, unknown>;
      args?: Record<string, unknown>;
    };
    const toolName = ev.toolName;
    const input: Record<string, unknown> | undefined = ev.input ?? ev.args;
    const isBashTool = toolName === "bash" || toolName === "Bash";

    if (mode !== "accept-all") {
      // One-time transparency notices: they concern auto-approving shell
      // commands, so they fire only on bash tool calls while the gate is
      // active (in accept-all mode nothing is gated, and non-bash tools
      // never touch the allowlist — a notice would be noise).
      const state = currentBashAllow();
      // Project-scoped prefixes are active (the repo's own settings file
      // is auto-approving shell commands).
      if (isBashTool && state && state.projectPrefixes > 0 && !state.notified) {
        state.notified = true;
        if (ctx.hasUI)
          ctx.ui.notify(
            `bash allowlist: ${state.projectPrefixes} project-scoped prefix(es) active from .pi/settings.json: ${formatPrefixList(state.projectPrefixList)}`,
            "info",
          );
      }
      // Same, for repo-scoped prefixes the user saved via /allow in their
      // user settings file (explicit user action, but still worth a one-time
      // "this is auto-approving shell commands here" note). Own flag so both
      // notices can fire in a session that has both kinds active.
      if (
        isBashTool &&
        state &&
        state.repoPrefixes > 0 &&
        !state.repoNotified
      ) {
        state.repoNotified = true;
        if (ctx.hasUI)
          ctx.ui.notify(
            `bash allowlist: ${state.repoPrefixes} repo-scoped prefix(es) active for this repo (via /allow in your settings): ${formatPrefixList(state.repoPrefixList)}`,
            "info",
          );
      }

      // Effective sandbox policies differ from the defaults → one-time
      // transparency notice (same spirit as the allowlist notices above):
      // the session's shell gate is not the stock one (commonly a trusted
      // repo's .pi/settings.json tightening a language family). Uses the
      // EFFECTIVE policies — i.e. including /sandbox-session overrides:
      // a session-only non-default policy must be announced too (it used to
      // resolve without them and never produced the notice).
      const sandboxResolution = isBashTool
        ? effectiveSandbox(ctx.cwd, sessionIdOf(ctx))
        : null;
      if (isBashTool && sandboxResolution && !sandboxPoliciesNotified) {
        const nonDefault = SANDBOX_SCOPES.some(
          (s) => sandboxResolution.policies[s] !== DEFAULT_SANDBOX_POLICIES[s],
        );
        if (nonDefault) {
          sandboxPoliciesNotified = true;
          if (ctx.hasUI)
            ctx.ui.notify(
              `sandbox policies active (non-default): python=${sandboxResolution.policies.python}, typescript=${sandboxResolution.policies.typescript}, dangerous=${sandboxResolution.policies.dangerous} — /sandbox shows their sources; /sandbox <python|typescript|dangerous> <allow|deny|ask> changes one`,
              "info",
            );
        }
      }

      if (isBashTool) {
        const cmd = input?.command;
        if (typeof cmd === "string") {
          // A missing state here means ensureBashAllowLoaded produced no
          // entry; log it instead of failing silently.
          if (!state)
            console.error(
              "permission-gate: bash allowlist state missing (ensureBashAllowLoaded produced no entry) — falling back to builtins + env safe prefixes (repo-settings prefixes unavailable without state)",
            );
          // If state is unexpectedly missing, fall back to the builtins + env
          // safe-prefix union rather than an empty list — an empty list would
          // block even `git status`. Believed unreachable (ensureBashAllowLoaded
          // always installs an entry) but safe by construction.
          const sessionId = sessionIdOf(ctx);
          // ONE fresh read of the security policy sources for this decision
          // batch (prefix policies + path view): loadSecurityViews is
          // deliberately unmemoized, so reading it once per bash tool_call
          // bounds the hot-path I/O.
          const views = loadSecurityViews(ctx.cwd, sessionId);
          // Base allowlist = builtins ∪ env ∪ settings (cached per repo
          // key). On top of it, this session's prefix-policy "allow"
          // entries — the dangerous_tool prompt's "For this Session"
          // approval lands in the shared per-session store in exactly
          // this shape. Session scope beats every other scope for the
          // session's lifetime, so an approved command classifies safe
          // here and runs through the normal bash tool without
          // re-prompting. One-way merge — the cached allowlist is never
          // mutated.
          const baseSafePrefixes = state?.safePrefixes ?? getSafePrefixes();
          const sessionAllowPrefixes = views.prefixSources.session
            ? [...views.prefixSources.session.entries]
                .filter(([, policy]) => policy === "allow")
                .map(([prefix]) => prefix)
            : [];
          const safePrefixes =
            sessionAllowPrefixes.length > 0
              ? [...baseSafePrefixes, ...sessionAllowPrefixes]
              : baseSafePrefixes;
          const prefixPolicyFor = (
            segment: string,
          ): PrefixPolicyResult | null =>
            effectivePrefixPolicyForSources(segment, views.prefixSources);
          // One-time transparency notice: active non-default security
          // policies (prefix deny/ask entries, path entries, session
          // blanket) — the security layer is not at stock defaults.
          if (!securityPoliciesNotified) {
            const active: string[] = [];
            const pp = views.prefixSources;
            // Session scope: per-entry overrides first (each is its own
            // line), then the blanket — both are session-scoped.
            if (pp.session) {
              for (const [prefix, policy] of pp.session.entries)
                active.push(`prefix "${prefix}" = ${policy} [session]`);
              if (pp.session.blanket)
                active.push(`prefixes=${pp.session.blanket} [session]`);
            }
            for (const [sourceName, scope] of [
              ["project", pp.project],
              ["repo", pp.repo],
              ["global", pp.global],
            ] as const) {
              if (!scope) continue;
              for (const [prefix, policy] of scope)
                if (policy !== "allow")
                  active.push(`prefix "${prefix}" = ${policy} [${sourceName}]`);
            }
            if (views.pathView.session)
              active.push(`paths=${views.pathView.session} [session]`);
            for (const [keyPath, policy] of views.pathView.sessionEntries)
              active.push(`path "${keyPath}" = ${policy} [session]`);
            for (const [keyPath, entry] of views.pathView.entries)
              active.push(
                `path "${keyPath}" = ${entry.policy} [${entry.source}]`,
              );
            if (active.length > 0) {
              securityPoliciesNotified = true;
              if (ctx.hasUI)
                ctx.ui.notify(
                  `security policies active: ${active.slice(0, 4).join(", ")}${active.length > 4 ? `, and ${active.length - 4} more` : ""} — /security shows their sources`,
                  "info",
                );
            }
          }
          // One-time notice: the bash_allow migration write failed and this
          // session is reading the legacy key (fail-safe fallback).
          if (bashAllowLegacyFallback && !bashAllowMigrationFailedNotified) {
            bashAllowMigrationFailedNotified = true;
            if (ctx.hasUI)
              ctx.ui.notify(
                "security prefix migration failed — the legacy bash_allow allowlist is in effect for this session (no allows dropped)",
                "warning",
              );
          }
          // Re-resolved per call (freshness-keyed memo, see
          // resolveSandboxPoliciesDetailedCached — lstat-only until a
          // settings/trust file or sandbox env var actually changes): a
          // /sandbox edit or settings change applies on the very next
          // command, with no session reload. Session-scoped overrides
          // (/sandbox-session) apply likewise — fresh store read per call.
          // Reuses the single resolution computed for the notice above.
          const policies =
            sandboxResolution?.policies ??
            resolveSandboxPoliciesDetailedCached(ctx.cwd).policies;
          const decision = evaluateBashGated(
            cmd,
            safePrefixes,
            policies,
            ctx.cwd,
            prefixPolicyFor,
          );
          if (mode === "manual") {
            // manual = no auto-execution and no auto-prompt: anything not
            // pre-approved is blocked outright (policies may tighten, but
            // never loosen, the gate).
            if (decision.kind !== "allow") {
              return {
                block: true,
                reason: "manual permission mode: bash command not pre-approved",
              };
            }
          } else if (decision.kind === "block") {
            return { block: true, reason: decision.reason };
          } else if (decision.kind === "ask") {
            if (!ctx.hasUI) {
              return {
                block: true,
                reason: `${decision.reason} (sandbox policy 'ask' but no UI available to confirm)`,
              };
            }
            // Ring the bell + optional audio exactly like ask_user does
            // (the same audio-clues attention cue), so the prompt gets the
            // user's attention.
            playAttentionCue(ctx.cwd, ctx);
            // Publish that THIS call is now blocked on a human (the
            // human-wait marker, keyed by the in-flight toolCallId): the
            // tool-timeout extension re-arms its wall-clock timer on top of
            // it, and the concurrency extension releases the session slot
            // for the duration — the same user-wait treatment as ask_user.
            // ALWAYS cleared in the finally: a rejected/cancelled prompt
            // must never leave a stale wait behind.
            const waitId =
              typeof ev.toolCallId === "string" && ev.toolCallId !== ""
                ? ev.toolCallId
                : `bash-gate-${Date.now()}`;
            beginHumanWait(waitId);
            let approved: boolean;
            try {
              // The body is the command alone (the ask prompt's language
              // is unified with dangerous_tool's — one approval language).
              approved = await ctx.ui.confirm(
                "Dangerous Command, Execute?",
                `$ ${cmd}`,
              );
            } catch {
              approved = false; // a cancelled/rejected confirm fails closed
            } finally {
              endHumanWait(waitId);
            }
            if (!approved) {
              return {
                block: true,
                reason: `user denied execution — ${decision.reason}`,
              };
            }
            // Record the approval for THIS exact call: the security
            // extension consumes the marker (same unique toolCallId) to
            // suppress the destructive-pattern double-prompt. Fail-safe —
            // a failure only forfeits the suppression (the confirm still
            // fires; strictly safer).
            try {
              if (typeof ev.toolCallId === "string" && ev.toolCallId !== "")
                markGateApproval(ev.toolCallId);
            } catch {
              /* fail-safe */
            }
            return undefined;
          }
        }
      }
    }

    const external = getExternalWorkspaceAccess(toolName, input, ctx.cwd);
    if (!external || config.externalFilePolicy === "accept") return;

    const reasonBase = `external file access outside workspace: ${external.summary}`;
    if (config.externalFilePolicy === "deny") {
      return { block: true, reason: reasonBase };
    }
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `${reasonBase} (policy=ask but no UI available)`,
      };
    }

    const allowed = await ctx.ui.confirm(
      "Allow external file access?",
      [
        `${toolName} wants to access a path outside the current workspace.`,
        "",
        `Target: ${external.summary}`,
        `Workspace: ${ctx.cwd}`,
        "",
        "Use /workspace-permissions deny|ask|accept to change this policy.",
      ].join("\n"),
    );
    if (!allowed) {
      return {
        block: true,
        reason: `external file access denied by user: ${external.summary}`,
      };
    }
  });
}
