/**
 * Fleet web-UI slash commands (`/web-ui`, `/web-ui-dirs`,
 * `/web-ui-password`).
 *
 * Extracted from index.ts: registration and handler bodies only — every
 * piece of behavior is injected via deps (note/tick/stopAll/whitelist), so
 * index.ts remains the single owner of extension state.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import {
  forceReleaseOwner,
  getWebUiUrl,
  isCredentialRecord as sharedIsCredentialRecord,
  readMembers,
  readWebUiPasswordHash,
  readWebUiStatus,
} from "../_shared/webui-state.mjs";
import {
  updateGlobalSettings,
  readGlobalSettingsDoc,
} from "../_shared/little-coder-settings.mjs";
import type { DirWhitelist } from "./web-ui-dirs.ts";

/** PBKDF2-SHA256 iteration count for the web-UI credential record. */
const WEBUI_KDF_ITER = 100_000;

/**
 * Floor for the configured password minimum. The knob
 * (`little_coder.web_ui_password_min_length`) can only RAISE the bar, never
 * lower it: 8 is also what makes the `/web-ui-password clear` literal
 * unambiguous (a 5-char password could never collide with "clear"), so a
 * hand-edit of the settings file must not be able to drop the floor.
 */
const WEBUI_PASSWORD_MIN_FLOOR = 8;

/**
 * Length below which setting a password triggers the LAN warning. Setting
 * ANY password switches the bind from 127.0.0.1 to 0.0.0.0 over PLAIN HTTP
 * (server.mjs desiredBindHost), so a short credential is simultaneously
 * sniffable on the wire and cheap to crack offline against the stolen KDF
 * record — 12 is the pragmatic bar for a shared secret re-typed by humans.
 */
const WEBUI_PASSWORD_LAN_WARN_LEN = 12;

/**
 * Effective minimum password length: `little_coder.web_ui_password_min_length`
 * from the GLOBAL settings doc, clamped to the {@link
 * WEBUI_PASSWORD_MIN_FLOOR} floor. Anything non-integer / below the floor /
 * unreadable (settings throw) falls back to the floor — the knob can only
 * ever make passwords STRICTER, and a corrupt knob can never lock everyone
 * out (default stays 8, so nobody is refused who was accepted before).
 */
function webUiPasswordMinLength(): number {
  let doc: unknown;
  try {
    doc = readGlobalSettingsDoc();
  } catch {
    return WEBUI_PASSWORD_MIN_FLOOR; // unreadable settings → floor (fail open toward the DEFAULT, not toward weakness)
  }
  const ns =
    doc && typeof doc === "object"
      ? (doc as Record<string, unknown>).little_coder
      : undefined;
  const raw =
    ns && typeof ns === "object" && !Array.isArray(ns)
      ? (ns as Record<string, unknown>).web_ui_password_min_length
      : undefined;
  return typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= WEBUI_PASSWORD_MIN_FLOOR
    ? raw
    : WEBUI_PASSWORD_MIN_FLOOR;
}

/** A v2 web-UI credential record (salted PBKDF2-SHA256). */
interface CredentialRecord {
  v: 2;
  salt: string; // 64 hex chars = 32 bytes
  iter: number;
  hash: string; // 64 hex chars = 32 bytes
}

/** Build the v2 credential record for a raw password (32-byte random salt). */
function buildCredentialRecord(pw: string): CredentialRecord {
  const salt = randomBytes(32).toString("hex");
  const hash = pbkdf2Sync(
    pw,
    Buffer.from(salt, "hex"),
    WEBUI_KDF_ITER,
    32,
    "sha256",
  ).toString("hex");
  return { v: 2, salt, iter: WEBUI_KDF_ITER, hash };
}

/**
 * Is `v` a well-formed v2 credential record? Thin TS type-guard wrapper
 * over the SHARED validator (_shared/webui-state.mjs `isCredentialRecord`
 * — the single source of truth, also used by the server's readPasswordHash
 * fail-closed gate); only the `v is CredentialRecord` narrowing lives here.
 */
const isCredentialRecord = (v: unknown): v is CredentialRecord =>
  sharedIsCredentialRecord(v);

/** Behaviors the command handlers need from the extension. */
export interface RegisterWebUiCommandDeps {
  note: (
    ctx: ExtensionCommandContext,
  ) => (message: string, type?: "info" | "warning" | "error") => void;
  tick: (requestedEnabled?: boolean) => void | Promise<void>;
  stopAll: (releaseOwnership: boolean) => Promise<void>;
  whitelist: DirWhitelist;
}

export function registerWebUiCommands(
  pi: ExtensionAPI,
  deps: RegisterWebUiCommandDeps,
): () => void {
  const { note, tick, stopAll, whitelist } = deps;

  const webUiCommand: Parameters<ExtensionAPI["registerCommand"]>[1] = {
    description: "",
    handler: async (args, ctx) => {
      const say = note(ctx);
      const arg = (args ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (arg === "on" || arg === "off") {
        const on = arg === "on";
        const res = await updateGlobalSettings((doc) => {
          const ns = doc.little_coder;
          if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
            // Absent or corrupt namespace: do NOT spread it (an Array would
            // spread into a nonsense object and clobber the file) — replace
            // wholesale, same as addAllowedDir's guard.
            doc.little_coder = { web_ui: on };
          } else {
            (ns as Record<string, unknown>).web_ui = on;
          }
        });
        if (!res.ok) {
          say(`web-UI: settings write failed: ${res.error}`, "error");
          return;
        }
        if (on) {
          // Await the owner tick's listen/persist step so port 0 is rendered
          // as the kernel-assigned port in every URL-bearing message. Keep
          // the legacy fire-and-forget command behavior if the tick itself
          // fails; the tick's own error path remains authoritative.
          try {
            await tick(true);
          } catch {
            // The command still reports the current (possibly pending) URL.
          }
          // Shared-machine warning (H1): the loopback dashboard is a local
          // control plane — without a password, ANY user/process on the
          // machine can read transcripts and prompt/steer/abort agents.
          // Read LAZILY here: /web-ui-password set/clear applies to the very
          // next `/web-ui on`, no restart involved. The reader returns the
          // RAW stored value (null when unset); format validation happens
          // HERE (and in the server's readPasswordHash), not in the reader —
          // a present-but-malformed hash means the dashboard is FAIL-CLOSED
          // LOCKED, not "protected".
          let storedHash: unknown;
          try {
            storedHash = readWebUiPasswordHash();
          } catch {
            // An unexpected reader failure is unknown credential state, not
            // an absent password. Keep the dashboard locked below.
            storedHash = undefined;
          }
          const passwordValid = isCredentialRecord(storedHash);
          say(
            `web UI enabled — ${getWebUiUrl()} (starts on the next tick if this terminal owns it)${
              passwordValid
                ? " (password protected — bound to 0.0.0.0, reachable on the LAN)"
                : ""
            }`,
            "info",
          );
          if (storedHash === null) {
            // Security M1: the open (no-password) state is the DEFAULT, so
            // this warning must be prominent: the exact URL with port plus
            // an explicit red set-a-password line. The TUI renders notify()
            // text through an ANSI-capable text component (ink Text + chalk
            // theme — see showWarning in pi-coding-agent interactive mode),
            // so \x1b[31m red is honored.
            say(
              `warning: ${getWebUiUrl()} is OPEN — no password set. This ` +
                `loopback dashboard is a local control plane: ANY user or ` +
                `process on this machine can read session transcripts, ` +
                `prompt/steer/abort agents, and spawn children.\n` +
                `\x1b[31mSet a password: /web-ui-password <password>\x1b[0m`,
              "warning",
            );
          } else if (!passwordValid) {
            say(
              "warning: the stored web_ui_password_hash is malformed (it must be a v2 KDF record — a legacy bare sha256 value is unsupported) — the dashboard is LOCKED (fail-closed). Reset it with: /web-ui-password <password>",
              "warning",
            );
          }
        } else {
          // Capture the live URL before releasing the owner row clears its
          // persisted endpoint.
          const stoppedUrl = getWebUiUrl();
          await stopAll(true);
          say(`web UI disabled — ${stoppedUrl} stopped`, "info");
        }
        return;
      }
      if (arg === "status" || arg === "") {
        const st = readWebUiStatus();
        const members = readMembers().length;
        const owner =
          st.ownerPid === null || st.ownerPid === undefined
            ? "none"
            : st.ownerPid === process.pid
              ? `pid ${st.ownerPid} (this terminal)`
              : `pid ${st.ownerPid}`;
        say(
          `web UI ${st.enabled ? "enabled" : "disabled"} · owner: ${owner} · members: ${members} · bind: ${
            st.remote ? "0.0.0.0 (LAN)" : "127.0.0.1 (loopback)"
          } · ${st.url}`,
          "info",
        );
        return;
      }
      if (arg === "force-release") {
        // Breaks a wedged election (e.g. a dead owner whose pid was reused):
        // the current LIVE owner re-asserts on its next 5 s tick, so it is
        // self-healing, not destructive.
        const res = await forceReleaseOwner();
        say(
          res.released
            ? "web UI ownership released — a live TUI member will (re)claim within ~5-10 s (the current owner re-asserts on its next tick when it is still the best candidate)"
            : "no owner recorded — nothing released",
          "info",
        );
        return;
      }
      say("usage: /web-ui on | off | status | force-release", "warning");
    },
  };
  const register = () => {
    webUiCommand.description = `Fleet web-UI: /web-ui on | off | status | force-release (${getWebUiUrl()})`;
    pi.registerCommand("web-ui", webUiCommand);
  };
  register();

  pi.registerCommand("web-ui-dirs", {
    description: "Spawn whitelist: /web-ui-dirs add <path> | rm <path> | list",
    handler: async (args, ctx) => {
      const say = note(ctx);
      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0]?.toLowerCase() ?? "";
      const rest = tokens.slice(1).join(" ").trim();
      try {
        if (sub === "add") {
          if (!rest) {
            say("usage: /web-ui-dirs add <path>", "warning");
            return;
          }
          const r = await whitelist.add(rest);
          say(
            r.ok ? `web-ui-dirs: allowed ${rest}` : `web-ui-dirs: ${r.error}`,
            r.ok ? "info" : "error",
          );
          return;
        }
        if (sub === "rm") {
          if (!rest) {
            say("usage: /web-ui-dirs rm <path>", "warning");
            return;
          }
          const r = await whitelist.remove(rest);
          say(
            r.ok ? `web-ui-dirs: removed ${rest}` : `web-ui-dirs: ${r.error}`,
            r.ok ? "info" : "error",
          );
          return;
        }
        if (sub === "list" || sub === "") {
          const current = whitelist.list();
          if (current.length === 0) {
            say(
              "web-ui-dirs: no allowed spawn directories (nothing can be spawned)",
              "info",
            );
            return;
          }
          say("web-ui-dirs: " + current.join(", "), "info");
          return;
        }
        say("usage: /web-ui-dirs add <path> | rm <path> | list", "warning");
      } catch (err) {
        say(`web-ui-dirs: ${String(err)}`, "error");
      }
    },
  });

  pi.registerCommand("web-ui-password", {
    description:
      "Web-UI API password: /web-ui-password <password> | /web-ui-password clear",
    handler: async (args, ctx) => {
      const say = note(ctx);
      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0]?.toLowerCase() ?? "";
      if (sub === "" || sub !== "clear") {
        const pw = tokens.join(" ").trim();
        if (!pw) {
          say(
            "usage: /web-ui-password <password>  |  /web-ui-password clear",
            "warning",
          );
          return;
        }
        if (pw.length < webUiPasswordMinLength()) {
          // Exact historical wording at the floor (tests pin it byte-for-
          // byte); the knob's value only ever substitutes into the number.
          say(
            `password must be at least ${webUiPasswordMinLength()} characters`,
            "error",
          );
          return;
        }
        // Only a salted PBKDF2-SHA256 credential record is persisted (the
        // server re-derives the digest from the raw password it receives
        // over the loopback connection and compares in constant time) — the
        // plaintext password is never written to disk.
        const record = buildCredentialRecord(pw);
        const res = await updateGlobalSettings((doc) => {
          const ns = doc.little_coder;
          if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
            // Absent or corrupt namespace: do NOT spread it (an Array would
            // spread into a nonsense object and clobber the file) — replace
            // wholesale, same as web-ui's guard above.
            doc.little_coder = { web_ui_password_hash: record };
          } else {
            (ns as Record<string, unknown>).web_ui_password_hash = record;
          }
        });
        if (!res.ok) {
          say(`web-UI password: settings write failed: ${res.error}`, "error");
          return;
        }
        // Re-read-verify (the pattern web-ui-dirs uses for the shared
        // writer): the record must round-trip through the file field-for-
        // field (the JSON writer preserves key order, but compare explicitly
        // so a re-write that dropped a field is caught, not papered over).
        const reread = readWebUiPasswordHash();
        if (
          !isCredentialRecord(reread) ||
          reread.salt !== record.salt ||
          reread.iter !== record.iter ||
          reread.hash !== record.hash
        ) {
          say(
            "web-UI password: settings write failed: re-read mismatch",
            "error",
          );
          return;
        }
        say(
          "web UI password set (salted PBKDF2-SHA256 KDF record stored in global settings; the password itself is never stored). The dashboard re-binds to 0.0.0.0 within ~1 s (reachable on the LAN, all API requests gated by the password); on an untrusted network prefer an SSH tunnel",
          "info",
        );
        if (pw.length < WEBUI_PASSWORD_LAN_WARN_LEN) {
          // Loud nudge at the moment the exposure is (re-)armed: password
          // set ⇒ 0.0.0.0 bind ⇒ plain-HTTP LAN surface. A short secret on
          // that surface is the weakest corner of the design (see
          // WEBUI_PASSWORD_LAN_WARN_LEN). Advisory only — the setting
          // already took effect; re-run with a longer password to clear it.
          say(
            `warning: ${pw.length}-character password is short for the LAN bind this just enabled (0.0.0.0 over plain HTTP — sniffable and brute-forceable): prefer at least ${WEBUI_PASSWORD_LAN_WARN_LEN} characters and/or an SSH tunnel (minimum configurable via little_coder.web_ui_password_min_length)`,
            "warning",
          );
        }
        return;
      }
      // NOTE: the literal argument "clear" IS the clear action — there is no
      // functional ambiguity because passwords are min 8 chars, so a 5-char
      // password "clear" can never be set; do not "fix" this into a flag.
      // clear: `delete` provably removes the key (the writer serializes
      // with JSON.stringify, which never emits deleted keys; an
      // `= undefined` assignment would too, but `delete` keeps undefined
      // out of the picture entirely). `return false` skips the write when
      // there is nothing to clear (no namespace / key already absent),
      // so a clear on a clean settings file never rewrites it.
      const res = await updateGlobalSettings((doc) => {
        const ns = doc.little_coder as Record<string, unknown> | undefined;
        if (!ns || typeof ns !== "object" || Array.isArray(ns)) return false;
        if (!("web_ui_password_hash" in ns)) return false;
        delete ns.web_ui_password_hash;
      });
      if (!res.ok) {
        say(`web-UI password: settings write failed: ${res.error}`, "error");
        return;
      }
      say(
        "web UI password cleared (the dashboard re-binds to 127.0.0.1 loopback within ~1 s)",
        "info",
      );
    },
  });
  return register;
}
