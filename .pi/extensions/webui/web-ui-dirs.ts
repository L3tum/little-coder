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
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  readLittleCoderScope,
  updateGlobalSettings,
} from "../_shared/little-coder-settings.mjs";
import { expandHome } from "../_shared/webui-state.mjs";

/** Result of one whitelist mutation. */
type DirOpResult = { ok: boolean; error?: string };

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
    let real: string;
    try {
      real = realpathSync(expanded);
    } catch {
      return { ok: false, error: `path does not exist: ${dir}` };
    }
    if (!isDir(real)) return { ok: false, error: `not a directory: ${dir}` };
    const current = list();
    if (
      current.some((d) => {
        try {
          return realpathSync(expandHome(d)) === real;
        } catch {
          return false;
        }
      })
    ) {
      return { ok: true };
    }
    const res = await updateGlobalSettings((doc) => {
      const ns = doc.little_coder as Record<string, unknown> | undefined;
      if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
        // Absent or corrupt namespace: do NOT spread it (an Array would
        // spread into a nonsense object and clobber the file). A
        // non-object/array-free namespace is unusable, and `current` is []
        // in every reachable case of this branch, so replace wholesale.
        // Persist the RESOLVED path: the read side re-expands entries at
        // spawn time against a (possibly different) owner's cwd, so a
        // relative entry would silently change meaning later.
        doc.little_coder = { web_ui_allowed_dirs: [real] };
      } else {
        const arr = ns.web_ui_allowed_dirs;
        ns.web_ui_allowed_dirs = [
          ...(Array.isArray(arr) ? (arr as string[]) : []),
          real,
        ];
      }
    });
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  async function remove(dir: string): Promise<DirOpResult> {
    if (typeof dir !== "string" || !dir.trim())
      return { ok: false, error: "path is required" };
    const isSame = (d: string): boolean => {
      if (d === dir) return true;
      try {
        return realpathSync(expandHome(d)) === realpathSync(expandHome(dir));
      } catch {
        return false;
      }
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
      const idx = (arr as unknown[]).findIndex(
        (d) => typeof d === "string" && isSame(d),
      );
      // No match inside the lock (concurrently removed) → no-op success.
      if (idx < 0) return;
      (arr as string[]).splice(idx, 1);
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

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
