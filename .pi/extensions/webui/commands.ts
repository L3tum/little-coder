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
import { createHash } from "node:crypto";
import {
  forceReleaseOwner,
  readMembers,
  readWebUiPasswordHash,
  readWebUiStatus,
  WEBUI_URL,
} from "../_shared/webui-state.mjs";
import { updateGlobalSettings } from "../_shared/little-coder-settings.mjs";
import type { DirWhitelist } from "./web-ui-dirs.ts";

/** Behaviors the command handlers need from the extension. */
export interface RegisterWebUiCommandDeps {
  note: (
    ctx: ExtensionCommandContext,
  ) => (message: string, type?: "info" | "warning" | "error") => void;
  tick: () => void | Promise<void>;
  stopAll: (releaseOwnership: boolean) => Promise<void>;
  whitelist: DirWhitelist;
}

export function registerWebUiCommands(
  pi: ExtensionAPI,
  deps: RegisterWebUiCommandDeps,
): void {
  const { note, tick, stopAll, whitelist } = deps;

  pi.registerCommand("web-ui", {
    description: `Fleet web-UI: /web-ui on | off | status | force-release (${WEBUI_URL})`,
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
          // Shared-machine warning (H1): the loopback dashboard is a local
          // control plane — without a password, ANY user/process on the
          // machine can read transcripts and prompt/steer/abort agents.
          // Read LAZILY here: /web-ui-password set/clear applies to the very
          // next `/web-ui on`, no restart involved. The reader returns the
          // RAW stored value (null when unset); format validation happens
          // HERE (and in the server's readPasswordHash), not in the reader —
          // a present-but-malformed hash means the dashboard is FAIL-CLOSED
          // LOCKED, not "protected".
          const storedHash = readWebUiPasswordHash();
          const passwordValid =
            typeof storedHash === "string" && /^[0-9a-f]{64}$/.test(storedHash);
          say(
            `web UI enabled — ${WEBUI_URL} (starts on the next tick if this terminal owns it)${
              passwordValid ? " (password protected)" : ""
            }`,
            "info",
          );
          if (storedHash === null) {
            say(
              "warning: the dashboard on 127.0.0.1 is a local control plane — ANY user or process on this machine can read session transcripts, prompt/steer/abort agents, and spawn children. On a shared machine set a password: /web-ui-password <password>",
              "warning",
            );
          } else if (!passwordValid) {
            say(
              "warning: the stored web_ui_password_hash is malformed — the dashboard is LOCKED (fail-closed). Reset it with: /web-ui-password <password>",
              "warning",
            );
          }
          void tick(); // start immediately if eligible
        } else {
          // Off: if I am the owner, stop serving now.
          await stopAll(true);
          say(`web UI disabled — ${WEBUI_URL} stopped`, "info");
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
          `web UI ${st.enabled ? "enabled" : "disabled"} · owner: ${owner} · members: ${members} · ${st.url}`,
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
  });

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
        if (pw.length < 8) {
          say("password must be at least 8 characters", "error");
          return;
        }
        // Only the sha256 hex of the raw password is persisted (the
        // server compares the request token in constant time) — the
        // plaintext is never written to disk.
        const hash = createHash("sha256").update(pw, "utf8").digest("hex");
        const res = await updateGlobalSettings((doc) => {
          const ns = doc.little_coder;
          if (!ns || typeof ns !== "object" || Array.isArray(ns)) {
            // Absent or corrupt namespace: do NOT spread it (an Array would
            // spread into a nonsense object and clobber the file) — replace
            // wholesale, same as web-ui's guard above.
            doc.little_coder = { web_ui_password_hash: hash };
          } else {
            (ns as Record<string, unknown>).web_ui_password_hash = hash;
          }
        });
        if (!res.ok) {
          say(`web-UI password: settings write failed: ${res.error}`, "error");
          return;
        }
        // Re-read-verify (the pattern web-ui-dirs uses for the shared
        // writer): the hash must round-trip through the file.
        if (readWebUiPasswordHash() !== hash) {
          say(
            "web-UI password: settings write failed: re-read mismatch",
            "error",
          );
          return;
        }
        say(
          "web UI password set (sha256 hash stored in global settings; the password itself is never stored)",
          "info",
        );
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
      say("web UI password cleared", "info");
    },
  });
}
