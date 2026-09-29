// ═══════════════════════════════════════════════════════════════════════════
// Non-blocking system-clipboard write
//
// The vendored `copyToClipboard` (pi-coding-agent) writes the X11 clipboard
// via `execSync("xclip ...")` / `execSync("xsel ...")`, 5 s timeout each, so
// a single copy can block the event loop for up to ~10 s. When those tools
// hang (headless, WSL, or a container where `DISPLAY` is set but the X server
// is unreachable), `execSync` blocks the loop for the full duration — which
// is what makes "copy on selection release / right-click" feel like the whole
// TUI freezing.
//
// This module replaces that with an async `spawn` (never blocks the loop), a
// short bounded timeout, a cached working backend, and an OSC 52 fallback. It
// is fire-and-forget safe: callers use `void copyClipboardText(text)`.
// OSC 52 is only emitted when `process.stdout` is a TTY (read at call time),
// and a failed probe throttles re-probing for 15 s (REPROBE_COOLDOWN_MS).
//
// Endgame: the non-blocking copy belongs upstream in
// @earendil-works/pi-coding-agent (dist/utils/clipboard.js uses execSync).
// Once the stack ships an async implementation, delete this module.
// ═══════════════════════════════════════════════════════════════════════════

import { spawn } from "node:child_process";

/**
 * Max time to wait for a clipboard process to accept our payload before we
 * abandon it and try the next backend. Healthy tools (wl-copy / xclip / xsel /
 * pbcopy / clip) finish in well under 100 ms; a hanging one blocks forever, so
 * anything near this bound means "give up, try the next".
 */
const PROC_TIMEOUT_MS = 1000;

/** OSC 52 payloads above this encoded length are dropped (terminal limit). */
const MAX_OSC52_ENCODED_LENGTH = 100_000;

/**
 * How long to hold off re-probing local clipboard tools after a probe
 * exhausted all candidates without success. Copies during the window emit
 * OSC 52 instead of spawning processes, so rapid right-click loops stay
 * cheap, while a tool that recovers (e.g. the X server comes up) is picked
 * up again within this window.
 */
const REPROBE_COOLDOWN_MS = 15_000;

type Backend =
  { kind: "proc"; command: string; args: string[] } | { kind: "osc52" };

/**
 * The last backend that actually succeeded. `undefined` = not probed yet, or
 * the last probe exhausted all candidates without success (failures are
 * never cached for the lifetime of the process).
 */
let detected: Backend | undefined;
/** Timestamp of the last failed probe. `0` = none yet. */
let lastProbeFailedAt = 0;
/** Serializes copies so rapid successive copies don't spawn a process storm. */
let copyTail: Promise<unknown> = Promise.resolve();

function isRemoteSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.MOSH_CONNECTION);
}

/**
 * Candidate clipboard backends in priority order for the current platform.
 * OSC 52 is always appended last as a terminal-side fallback.
 */
function candidateBackends(): Backend[] {
  const p = process.platform;
  if (p === "darwin") {
    return [{ kind: "proc", command: "pbcopy", args: [] }];
  }
  if (p === "win32") {
    return [{ kind: "proc", command: "clip", args: [] }];
  }
  // Linux (and any other POSIX platform).
  const cands: Backend[] = [];
  if (process.env.TERMUX_VERSION) {
    cands.push({ kind: "proc", command: "termux-clipboard-set", args: [] });
  }
  if (process.env.WAYLAND_DISPLAY) {
    cands.push({ kind: "proc", command: "wl-copy", args: [] });
  }
  if (process.env.DISPLAY) {
    cands.push({
      kind: "proc",
      command: "xclip",
      args: ["-selection", "clipboard"],
    });
    cands.push({
      kind: "proc",
      command: "xsel",
      args: ["--clipboard", "--input"],
    });
  }
  return cands;
}

function emitOsc52(text: string): boolean {
  // Guard first: when stdout is a pipe, OSC 52 can't reach a terminal and
  // would only write a base64 payload (possibly secrets) into logs. Read at
  // call time, not captured at import.
  if (!process.stdout.isTTY) return false;
  const encoded = Buffer.from(text, "utf8").toString("base64");
  if (encoded.length > MAX_OSC52_ENCODED_LENGTH) return false;
  try {
    process.stdout.write(`\x1b]52;c;${encoded}\x07`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a clipboard process asynchronously, feeding `text` on stdin. Resolves
 * `true` only on a clean (exit 0) finish within {@link PROC_TIMEOUT_MS}.
 * Never throws and never blocks the event loop.
 */
function runProc(
  backend: Extract<Backend, { kind: "proc" }>,
  text: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let proc: ReturnType<typeof spawn> | undefined;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        proc?.kill("SIGKILL");
      } catch {
        /* process may already be gone */
      }
      settle(false);
    }, PROC_TIMEOUT_MS);
    try {
      proc = spawn(backend.command, backend.args, {
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch {
      settle(false);
      return;
    }
    proc.on("error", () => settle(false));
    proc.on("close", (code) => settle(code === 0));
    const stdin = proc.stdin;
    if (!stdin) {
      settle(false);
      return;
    }
    stdin.on("error", () => {
      /* EPIPE if the tool exits before reading all input */
    });
    try {
      stdin.write(text);
      stdin.end();
    } catch {
      settle(false);
    }
  });
}

/**
 * Find a working backend, probing candidates in order. A successful probe also
 * completes the copy (the real payload is fed to the tool), so the caller
 * doesn't need to write it again.
 */
async function detect(text: string): Promise<Backend> {
  // Over a remote session the local tools target the *host's* clipboard, not
  // the user's machine — OSC 52 is the only path that reaches the terminal.
  if (isRemoteSession()) return { kind: "osc52" };
  for (const cand of candidateBackends()) {
    if (cand.kind === "proc" && (await runProc(cand, text))) {
      return cand;
    }
  }
  return { kind: "osc52" };
}

async function performCopy(text: string): Promise<boolean> {
  // Fast path: reuse the last known-good backend.
  if (detected) {
    if (detected.kind === "osc52") {
      // Only cached when OSC 52 was chosen by policy (remote session or
      // headless), so re-emitting it is the right move.
      return emitOsc52(text);
    }
    if (await runProc(detected, text)) return true;
    // Cached backend now hangs/fails (e.g. display went away) — forget it
    // and fall through to (re-)detection below.
    detected = undefined;
  }

  // No known-good backend. If the last probe failed inside the cooldown
  // window, skip spawning processes again and emit OSC 52 for this copy.
  if (
    lastProbeFailedAt !== 0 &&
    Date.now() - lastProbeFailedAt < REPROBE_COOLDOWN_MS
  ) {
    return emitOsc52(text);
  }

  const backend = await detect(text);
  if (backend.kind === "osc52") {
    if (isRemoteSession() || candidateBackends().length === 0) {
      // Policy chose OSC 52 (remote session, or headless with no local
      // tools) — it can't become available later, so cache it.
      detected = backend;
    } else {
      // All local probes failed: emit OSC 52 for this copy, but leave
      // `detected` undefined so a re-probe can retry local tools.
      lastProbeFailedAt = Date.now();
    }
    return emitOsc52(text);
  }
  detected = backend;
  // The winning probe already wrote the payload — nothing more to do.
  return true;
}

/**
 * Copy `text` to the system clipboard without ever blocking the event loop.
 *
 * Async: resolves `true` iff the payload was delivered (a proc backend
 * exited 0, or OSC 52 was emitted to a TTY stdout), `false` otherwise
 * (including oversized OSC 52 and non-TTY stdout) — and never rejects.
 * An empty string resolves `true` immediately (no-op success; callers
 * guard whitespace anyway).
 *
 * Fire-and-forget callers use `void copyClipboardText(text)`.
 */
export function copyClipboardText(text: string): Promise<boolean> {
  if (text.length === 0) return Promise.resolve(true);

  const step = copyTail.then(() => performCopy(text)).catch(() => false);
  copyTail = step;
  return step;
}
