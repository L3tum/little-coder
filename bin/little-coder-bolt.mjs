#!/usr/bin/env node
// little-coder bolt launcher (EXPERIMENTAL).
//
// The Node launcher (bin/little-coder.mjs) spawns the bundled pi JS entry under
// Node:
//     node --max-old-space-size=N --import <preload> <piEntry> <piArgs>
//
// This launcher instead spawns the Pi-Bolt NATIVE executable, which already
// bundles its own JS runtime + the pi coding-agent CLI. Pi-Bolt is a fork of
// Pi compiled ahead-of-time to a single binary; its CLI is pi-compatible and
// loads little-coder's .pi/extensions/*.ts extensions unchanged (Pi-Bolt keeps
// pi's jiti-based TS extension loader). No Node.js is required at run time.
//
// What is DIFFERENT from the Node launcher (see docs/pi-bolt-experimental.md):
//   * No `--import <subprocess-preload.mjs>`: that preload monkey-patches
//     childProcess.spawn to feed little-coder's tracked-children registry, which
//     powers the tool-timeout kill (30-min stuck-tool termination). The native
//     binary cannot be Node-preloaded, so tool-timeout enforcement is DISABLED
//     in this build. (Extensions still load and run normally.)
//   * No `--max-old-space-size`: that is a Node/V8 flag; the native binary has
//     no V8 heap knob. LITTLE_CODER_MAX_OLD_SPACE_MB is therefore a no-op here.
//   * Pi-Bolt is built on a NEWER pi than little-coder's bundled
//     @earendil-works/pi-coding-agent (^0.85.1 vs Pi-Bolt's pi v1.9.0), so
//     upstream pi behavior may differ from the Node build.
//
// Everything else — AGENTS.md base prompt, cwd AGENTS.md append, the full
// extension set, the quietStartup/lastChangelogVersion settings stamps, and
// signal forwarding — is replicated from bin/little-coder.mjs so the ONLY
// variable between the two launchers is the runtime.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverBundledExtensionArgs,
  resolveMaxOldSpaceMb,
  shouldAppendAgentsMd,
} from "./launcher-helpers.mjs";
import {
  bundledPackageArgs,
  readJson,
  resolveExtensionEntry,
  setPkgRoot,
  updateSettingsFile,
} from "./launcher-internal.mjs";

// ---- 1. Resolve package install root ----
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
setPkgRoot(pkgRoot);

// ---- 2. Resolve the Pi-Bolt native binary ----
// Lookup order:
//   1. LITTLE_CODER_BOLT_BINARY  (explicit path; dev/test hook, always honored)
//   2. <pkgRoot>/pi-bolt-runtime/pi   (from scripts/fetch-pi-bolt.sh)
//   3. ~/.pi-bolt/pi                  (official Pi-Bolt installer location)
//   4. "pi-bolt" on PATH              (installed via `pi-bolt` / npm / brew)
const BOLT_ENV = "LITTLE_CODER_BOLT_BINARY";
const candidates = [];
if (process.env[BOLT_ENV]) candidates.push(resolve(process.env[BOLT_ENV]));
candidates.push(join(pkgRoot, "pi-bolt-runtime", "pi"));
candidates.push(join(homedir(), ".pi-bolt", "pi"));

function whichOnPath(cmd) {
  const dirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const d of dirs) {
    const p = join(d, cmd);
    if (existsSync(p)) return p;
  }
  return null;
}
const boltBinary = candidates.find((p) => existsSync(p)) ?? whichOnPath("pi-bolt");

if (!boltBinary) {
  console.error(
    "little-coder-bolt: could not find the Pi-Bolt native binary.\n" +
      "Try one of:\n" +
      "  1. Run:  ./scripts/fetch-pi-bolt.sh      (downloads into pi-bolt-runtime/)\n" +
      "  2. Set:  LITTLE_CODER_BOLT_BINARY=/path/to/pi\n" +
      "  3. Install Pi-Bolt: curl -fsSL https://pi.dev/install.sh | sh  (then `pi-bolt` on PATH)\n",
  );
  process.exit(1);
}

// ---- 3. Auto-discover bundled extensions (identical to the Node launcher) ----
const rootPkgJson = readJson(join(pkgRoot, "package.json")) ?? {};
const extDir = join(pkgRoot, ".pi", "extensions");
const rawUserArgs = process.argv.slice(2);
const subagentMode = Boolean(
  process.env.LITTLE_CODER_SUBAGENT || process.env.PI_SUBAGENT_DEPTH,
);
const extArgs = discoverBundledExtensionArgs(extDir, {
  subagentMode,
  resolveExtensionEntry,
});
const packageArgs = bundledPackageArgs(rootPkgJson, { subagentMode });

// ---- 4. Compose pi argv (identical to the Node launcher, MINUS the Node-only
//        --import preload and --max-old-space-size heap cap) ----
const userArgs = rawUserArgs.filter((a) => a !== "--no-update-check");
const agentsMd = join(pkgRoot, "AGENTS.md");
const cwdAgentsMd = join(process.cwd(), "AGENTS.md");
const appendCwdAgents = shouldAppendAgentsMd(agentsMd, cwdAgentsMd);

const piArgs = [
  "--no-context-files",
  "--no-extensions",
  ...(existsSync(agentsMd) ? ["--system-prompt", agentsMd] : []),
  ...(appendCwdAgents ? ["--append-system-prompt", cwdAgentsMd] : []),
  ...extArgs,
  ...packageArgs,
  ...userArgs,
];

// ---- 5. Suppress pi's own version banner (same as the Node launcher) ----
if (process.env.PI_SKIP_VERSION_CHECK === undefined) {
  process.env.PI_SKIP_VERSION_CHECK = "1";
}

// ---- 6. Force pi's global quietStartup + pin lastChangelogVersion ----
// Replicated best-effort from the Node launcher. For the bolt build we stamp
// lastChangelogVersion with the Pi version that Pi-Bolt was built on (parsed
// from `<boltBinary> --version` → "1.9.0 (Pi-Bolt 1.4.1, ...)") so bolt's pi
// treats its own changelog as already-seen.
try {
  const agentDirEnv = process.env.PI_CODING_AGENT_DIR;
  let agentDir;
  if (agentDirEnv && agentDirEnv.trim().length > 0) {
    agentDir =
      agentDirEnv === "~"
        ? homedir()
        : agentDirEnv.startsWith("~/")
          ? homedir() + agentDirEnv.slice(1)
          : agentDirEnv;
  } else {
    agentDir = join(homedir(), ".pi", "agent");
  }
  mkdirSync(agentDir, { recursive: true });
  const globalSettingsPath = join(agentDir, "settings.json");

  // Best-effort read of the pi version bolt was built on.
  let boltPiVersion = "";
  try {
    const out = spawnSync(boltBinary, ["--version"], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const m = (out.stdout ?? "").match(/^(\d+\.\d+\.\d+)/);
    if (m) boltPiVersion = m[1];
  } catch {
    // best-effort; leave the stamp unset if we can't parse it
  }

  let globalSettings;
  if (existsSync(globalSettingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(globalSettingsPath, "utf-8"));
      if (parsed && typeof parsed === "object") globalSettings = parsed;
    } catch {
      // corrupted / non-object: guard unknown → attempt the write
    }
  }
  const mutated =
    !globalSettings ||
    globalSettings.quietStartup !== true ||
    (boltPiVersion && globalSettings.lastChangelogVersion !== boltPiVersion);
  if (mutated) {
    const result = await updateSettingsFile(globalSettingsPath, (doc) => {
      doc.quietStartup = true;
      if (boltPiVersion) doc.lastChangelogVersion = boltPiVersion;
    });
    if (!result.ok) {
      console.error(
        "little-coder-bolt: " +
          globalSettingsPath +
          " — " +
          result.error +
          " (file left untouched). Fix it manually.",
      );
    }
  }
} catch {
  // Best-effort. If we can't write the settings the TUI just shows the
  // [Extensions] inventory block — everything else still works.
}

// ---- 7. Spawn the native bolt binary in the user's cwd ----
// No --max-old-space-size (V8 flag, N/A for the native binary) and no
// --import preload (Node-only). The bolt binary is spawned directly with the
// same piArgs the Node launcher would pass after its Node-only prefix.
const childEnv = { ...process.env };
// Export the resolved cap for any descendant that expects the variable to be
// present (bolt ignores it, but the subagent runner's env spread still copies
// it — keep parity so behavior is identical to the Node build's env shape).
childEnv.LITTLE_CODER_MAX_OLD_SPACE_MB = String(resolveMaxOldSpaceMb());
if (process.env.LITTLE_CODER_TIMING === "1" && !process.env.PI_TIMING) {
  childEnv.PI_TIMING = "1";
}

const child = spawn(boltBinary, piArgs, {
  stdio: subagentMode ? ["ignore", "pipe", "pipe"] : "inherit",
  cwd: process.cwd(),
  env: childEnv,
});

if (subagentMode) {
  child.stdout?.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
}

const forward = (sig) => () => {
  try {
    child.kill(sig);
  } catch {
    // child already gone
  }
};
const forwardInt = forward("SIGINT");
const forwardTerm = forward("SIGTERM");
const forwardHup = forward("SIGHUP");
process.on("SIGINT", forwardInt);
process.on("SIGTERM", forwardTerm);
process.on("SIGHUP", forwardHup);

child.on("error", (err) => {
  console.error("little-coder-bolt: failed to start pi-bolt:", err.message);
  process.exit(1);
});

child.on("close", (code, signal) => {
  if (signal) {
    process.removeListener("SIGINT", forwardInt);
    process.removeListener("SIGTERM", forwardTerm);
    process.removeListener("SIGHUP", forwardHup);
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
