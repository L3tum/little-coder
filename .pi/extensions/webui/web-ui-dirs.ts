/**
 * Shared spawn-whitelist management (used by `/web-ui-dirs` AND the web UI
 * add_dir/remove_dir ops). Writes `little_coder.web_ui_allowed_dirs` in the
 * global settings. Never throws.
 *
 * Self-contained factory: the returned object closes over NO extension
 * state — the single instance created by index.ts is shared by the command
 * handlers (commands.ts) and the owner server (startWebUiServer's
 * addAllowedDir/removeAllowedDir ops), so the whitelist can never drift
 * between the two surfaces.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  readLittleCoderScope,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import { expandHome } from "../_shared/webui-state.mjs";
import { canonicalizePath } from "../_shared/security-policy.mjs";

/** Result of one whitelist mutation. */
type DirOpResult = { ok: boolean; error?: string };

/**
 * Shared top-level system directories refused by exact match against the
 * RESOLVED real path. Sub-paths of these are fine to allowlist (e.g. a
 * user's home under `/home` or `/Users`) — only the shared root itself is
 * refused, because any allowlisted dir would then contain every path.
 */
const SYSTEM_ROOTS = new Set([
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/media",
  "/mnt",
  "/opt",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/srv",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
  "/System",
  "/Library",
  "/Applications",
  "/Users",
]);

/** True if the resolved path is the filesystem root or a shared system root. */
function isSystemRoot(real: string): boolean {
  if (real === "/") return true; // posix root
  if (process.platform === "win32" && /^[A-Za-z]:\\?$/.test(real)) return true;
  return SYSTEM_ROOTS.has(real);
}

/** Canonical path used for allowlist identity comparisons. */
function canonicalDir(dir: string): string | null {
  if (typeof dir !== "string" || !dir.trim()) return null;
  try {
    // Do not path.resolve the raw spelling: link/.. is kernel-ordered.
    return canonicalizePath(process.cwd(), expandHome(dir));
  } catch {
    return null;
  }
}

/** Drop non-string entries and canonical duplicates while preserving order. */
function dedupeEntries(entries: unknown[]): {
  dirs: string[];
  changed: boolean;
} {
  const dirs: string[] = [];
  const seen = new Set<string>();
  let changed = false;
  for (const entry of entries) {
    if (typeof entry !== "string") {
      changed = true;
      continue;
    }
    const key = canonicalDir(entry) ?? `raw:${expandHome(entry)}`;
    if (seen.has(key)) {
      changed = true;
      continue;
    }
    seen.add(key);
    dirs.push(entry);
  }
  return { dirs, changed: changed || dirs.length !== entries.length };
}

/** The spawn-whitelist surface shared by /web-ui-dirs and the web-UI server. */
export interface DirWhitelist {
  add(dir: string): Promise<DirOpResult>;
  remove(dir: string): Promise<DirOpResult>;
  list(): string[];
}

export function createDirWhitelist(): DirWhitelist {
  async function add(dir: string): Promise<DirOpResult> {
    if (typeof dir !== "string" || !dir.trim())
      return { ok: false, error: "path is required" };
    const expanded = expandHome(dir);
    const real = canonicalDir(expanded);
    if (real === null) {
      return { ok: false, error: `path does not exist: ${dir}` };
    }
    let stats;
    try {
      stats = statSync(real);
    } catch {
      return { ok: false, error: `path does not exist: ${dir}` };
    }
    if (!stats.isDirectory()) {
      return { ok: false, error: `not a directory: ${dir}` };
    }
    if (isSystemRoot(real)) {
      return {
        ok: false,
        error: `refusing to allowlist a system directory: ${real}`,
      };
    }
    const res = await updateGlobalSettings((doc) => {
      const ns = doc.little_coder as Record<string, unknown> | undefined;
      if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
        // Absent or corrupt namespace: do NOT spread it (an Array would
        // spread into a nonsense object and clobber the file). Persist the
        // RESOLVED path so later owners cannot change its meaning.
        doc.little_coder = { web_ui_allowed_dirs: [real] };
        return;
      }
      const arr = ns.web_ui_allowed_dirs;
      const entries = Array.isArray(arr) ? arr : [];
      // This normalization runs INSIDE updateGlobalSettings' settings lock.
      // The old unlocked list() pre-check could race with another add and
      // persist duplicate aliases (including symlink aliases).
      const normalized = dedupeEntries(entries);
      const found = normalized.dirs.some((d) => canonicalDir(d) === real);
      if (found) {
        if (Array.isArray(arr) && !normalized.changed) return false;
        ns.web_ui_allowed_dirs = normalized.dirs;
        return;
      }
      ns.web_ui_allowed_dirs = [...normalized.dirs, real];
    });
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  async function remove(dir: string): Promise<DirOpResult> {
    if (typeof dir !== "string" || !dir.trim())
      return { ok: false, error: "path is required" };
    const target = canonicalDir(dir);
    const isSame = (d: string): boolean => {
      if (d === dir) return true;
      const canonical = canonicalDir(d);
      return target !== null && canonical === target;
    };
    // Pre-check against an UNLOCKED snapshot: friendly error only. The real
    // index is recomputed INSIDE the mutate closure below — a concurrent
    // add_dir between the snapshot and the lock would shift the index and
    // remove the WRONG entry from the security-relevant whitelist.
    const current = list();
    if (!current.some(isSame)) {
      return { ok: false, error: `not in the allowlist: ${dir}` };
    }
    const res = await updateGlobalSettings((doc) => {
      const ns = doc.little_coder as Record<string, unknown> | undefined;
      if (!ns || typeof ns !== "object" || Array.isArray(ns)) return;
      const arr = ns.web_ui_allowed_dirs;
      if (!Array.isArray(arr)) return;
      const kept = (arr as unknown[]).filter(
        (d) => typeof d === "string" && !isSame(d),
      );
      // Remove EVERY matching duplicate, not just the first array index.
      // Normalize the survivors in the same locked critical section too.
      const normalized = dedupeEntries(kept);
      const changed = kept.length !== arr.length || normalized.changed;
      // No match and no cleanup inside the lock → no-op success.
      if (!changed) return false;
      ns.web_ui_allowed_dirs = normalized.dirs;
    });
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  function list(): string[] {
    const scope = readLittleCoderScope(join(getAgentDir(), "settings.json"));
    const dirs = scope?.namespace?.web_ui_allowed_dirs;
    return Array.isArray(dirs)
      ? (dirs as string[]).filter((d) => typeof d === "string")
      : [];
  }

  return { add, remove, list };
}
