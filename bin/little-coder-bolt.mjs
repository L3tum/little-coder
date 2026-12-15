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
// pi's jiti-based TS extension loader for anything that loads from files; when
// a compiled-in build exists — scripts/compile-pi-bolt.sh ->
// pi-bolt-runtime/pi-compiled/pi — the extensions run as machine code instead).
// The binary itself needs no Node.js;
// this launcher script still runs on Node (it is a Node script).
//
// What is DIFFERENT from the Node launcher (see docs/pi-bolt-experimental.md):
//   * No `--import <subprocess-preload.mjs>`: that preload monkey-patches
//     childProcess.spawn to feed little-coder's tracked-children registry —
//     WITHOUT it, /subprocesses list/stop and /memory's live-children listing
//     go blind to bash-tool children. The 30-min stuck-tool kill does NOT
//     depend on that registry: the tool-timeout extension arms a wall-clock
//     timer and calls ctx.abort(), and the stuck-process kill comes from pi's
//     BUILT-IN bash tool (killProcessTree registered on the abort event in
//     pi's utils/shell.js) — code bundled INSIDE the bolt binary. The
//     abort→kill path was runtime-verified under bolt in a separate
//     session: a stuck command is killed at the tool timeout.
//   * No `--max-old-space-size`: that is a Node/V8 flag; the native binary has
//     no V8 heap knob. LITTLE_CODER_MAX_OLD_SPACE_MB is a no-op here (the
//     bolt tree never reads it — see "Known gap 2" in
//     docs/pi-bolt-experimental.md).
//   * Pi-Bolt is built on a NEWER pi than little-coder's bundled
//     @earendil-works/pi-coding-agent (^0.85.1 vs Pi-Bolt's Pi 1.10.0 as of
//     bolt-v1.4.9), so upstream pi behavior may differ from the Node build.
//
// Everything else — AGENTS.md base prompt, cwd AGENTS.md append, the full
// extension set, the quietStartup/lastChangelogVersion settings stamps, and
// signal forwarding — is replicated from bin/little-coder.mjs so the only
// RUNTIME-level variable between the two launchers is the runtime (remaining
// launcher-level divergences are listed in docs/pi-bolt-experimental.md
// "Known gaps").

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverBundledExtensionArgs,
  formatLaunchTiming,
  shouldAppendAgentsMd,
} from "./launcher-helpers.mjs";
import {
  bundledPackageArgs,
  readJson,
  resolveExtensionEntry,
  setPkgRoot,
  updateSettingsFile,
} from "./launcher-internal.mjs";

// ---- 0. Optional launch timing (LITTLE_CODER_TIMING=1) ----
// Phase marks on the launcher's critical path; one stderr line after spawn
// (the Node launcher's recordPhase pattern). recordPhase stores ABSOLUTE
// performance.now() marks; the emit near the end converts successive marks
// into PER-PHASE durations (discovery-t0, settings-discovery, spawn-settings)
// so the phases sum to ≈ total. This launcher has NO update-check phase, so
// updatecheck/updateprompt are emitted as a flat 0 ms — a documented
// divergence; zero keeps the line shape comparable to the Node launcher's
// output for A/B reads.
const LAUNCH_TIMING = process.env.LITTLE_CODER_TIMING === "1";
const TIMING = {
  t0: performance.now(),
  discovery: 0,
  settings: 0,
  spawn: 0,
};
const recordPhase = (name) => {
  TIMING[name] = performance.now();
};

// ---- 1. Resolve package install root ----
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
setPkgRoot(pkgRoot);

// ---- 2. Resolve the Pi-Bolt native binary ----
// Lookup order:
//   1. LITTLE_CODER_BOLT_BINARY      (documented user knob; validated, fails
//                                     closed — threat-model note below)
//   2. <pkgRoot>/pi-bolt-runtime/pi-compiled/pi
//                                     (from scripts/compile-pi-bolt.sh —
//                                     extensions baked into the binary as
//                                     machine code; used only when its
//                                     release version matches the vendored
//                                     stock binary's, so a stale compile of
//                                     an older release can't shadow a newer
//                                     fetch)
//   3. <pkgRoot>/pi-bolt-runtime/pi  (from scripts/fetch-pi-bolt.sh)
//   4. "pi-bolt" on PATH             (official installer layout: builds at
//                                     ~/.pi-bolt/pi-bolt-<plat>[-variant]/pi
//                                     plus a `pi-bolt` symlink in
//                                     ~/.local/bin — so a bare
//                                     ~/.pi-bolt/pi NEVER exists post-
//                                     install; the PATH scan covers the
//                                     official layout)
const BOLT_ENV = "LITTLE_CODER_BOLT_BINARY";

// LITTLE_CODER_BOLT_BINARY is the launcher's DOCUMENTED user knob (the
// docs' "How to try it" says `export LITTLE_CODER_BOLT_BINARY=/path/to/pi`)
// for pointing at an existing Pi-Bolt install.
//
// Threat model: if an attacker can set this variable they can point us at an
// arbitrary binary we execute — the same arbitrary-binary-execution surface
// as LITTLE_CODER_PI_ENTRY in the Node launcher. The decision here is
// deliberately DIFFERENT from that hook: this knob is NOT dev-gated because
// it is the user-facing way to point at an existing install, not a test/debug
// hook. The mitigation is fail-closed validation below (a missing path or a
// non-regular file is a hard error — NEVER a silent fall-through to another
// binary) plus this documentation.
const boltEnvRaw = process.env[BOLT_ENV];
let boltEnvPath = null;
if (boltEnvRaw) {
  boltEnvPath = resolve(boltEnvRaw);
  if (!existsSync(boltEnvPath)) {
    console.error(
      `little-coder-bolt: ${BOLT_ENV}=${boltEnvRaw} (resolved: ` +
        `${boltEnvPath}) does not exist — failing closed instead of ` +
        `falling through to another binary.`,
    );
    process.exit(1);
  }
  if (!statSync(boltEnvPath).isFile()) {
    console.error(
      `little-coder-bolt: ${BOLT_ENV}=${boltEnvRaw} (resolved: ` +
        `${boltEnvPath}) is not a regular file — failing closed instead ` +
        `of falling through to another binary.`,
    );
    process.exit(1);
  }
}

// pi-bolt.txt release manifest: "Pi-Bolt 1.4.9 (2026-07-08)" -> "1.4.9".
// null when the file is missing/unreadable or the line doesn't parse.
function readBoltReleaseVersion(manifestPath) {
  try {
    const firstLine =
      readFileSync(manifestPath, "utf8").split("\n", 1)[0] ?? "";
    const m = firstLine.match(/^Pi-Bolt\s+(\S+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

const stockBin = join(pkgRoot, "pi-bolt-runtime", "pi");
const compiledBin = join(pkgRoot, "pi-bolt-runtime", "pi-compiled", "pi");
const compiledManifest = join(
  pkgRoot,
  "pi-bolt-runtime",
  "pi-compiled",
  "pi-bolt.txt",
);

// Compiled-in build (scripts/compile-pi-bolt.sh): prefer it over the stock
// binary, but only when its release version matches the vendored stock
// binary's — otherwise a compile of an older release would shadow a newer
// fetch. When the stock manifest is unreadable (stock binary deleted to save
// disk) the compiled build's own manifest is trusted on its own.
let compiledCandidate = null;
let compiledMismatchNote = null;
if (existsSync(compiledBin) && statSync(compiledBin).isFile()) {
  const compiledVer = readBoltReleaseVersion(compiledManifest);
  const stockVer = readBoltReleaseVersion(
    join(pkgRoot, "pi-bolt-runtime", "pi-bolt.txt"),
  );
  if (compiledVer && (!stockVer || compiledVer === stockVer)) {
    compiledCandidate = compiledBin;
  } else {
    compiledMismatchNote =
      `little-coder-bolt: pi-bolt-runtime/pi-compiled/pi is Pi-Bolt ` +
      `${compiledVer ?? "unknown version"}, the vendored binary is Pi-Bolt ` +
      `${stockVer ?? "unknown version"} — using the stock binary. ` +
      `Re-run ./scripts/compile-pi-bolt.sh to rebuild the compiled build.`;
  }
}

const candidates = [];
if (boltEnvPath) candidates.push(boltEnvPath);
if (compiledCandidate) candidates.push(compiledCandidate);
candidates.push(stockBin);

// path.delimiter (":" on POSIX, ";" on Windows) — a hardcoded ":" split is
// POSIX-only and would miss every PATH entry after the first on Windows.
function whichOnPath(cmd) {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = join(d, cmd);
    if (existsSync(p)) return p;
  }
  return null;
}
const boltBinary =
  candidates.find((p) => existsSync(p)) ?? whichOnPath("pi-bolt");

// Note only when we actually resolved to a non-compiled binary (an explicit
// LITTLE_CODER_BOLT_BINARY override silences it: the user chose knowingly).
if (compiledMismatchNote && !boltEnvPath) {
  console.error(compiledMismatchNote);
}

if (!boltBinary) {
  console.error(
    "little-coder-bolt: could not find the Pi-Bolt native binary.\n" +
      "Searched (in order):\n" +
      `  1. ${BOLT_ENV} (explicit path set by you)\n` +
      "  2. <pkgRoot>/pi-bolt-runtime/pi-compiled/pi (scripts/compile-pi-bolt.sh output)\n" +
      "  3. <pkgRoot>/pi-bolt-runtime/pi (scripts/fetch-pi-bolt.sh output)\n" +
      "  4. `pi-bolt` on PATH (official installer symlink)\n" +
      "Try one of:\n" +
      "  1. Run:  ./scripts/fetch-pi-bolt.sh      (downloads into pi-bolt-runtime/)\n" +
      "  2. Set:  LITTLE_CODER_BOLT_BINARY=/path/to/pi\n" +
      "  3. Install Pi-Bolt: curl -fsSL https://pi-bolt.opensec.in/install.sh | sh  (then `pi-bolt` on PATH)\n",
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
// `--no-update-check` stripping: a DEAD filter in this launcher (there is no
// update-check phase here to suppress), but kept so the forwarded argv shape
// stays identical to the Node launcher's in case the phase is ever ported —
// and so bolt's pi never sees an unknown flag.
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
recordPhase("discovery");

// ---- 5. Suppress pi's own version banner (same as the Node launcher) ----
if (process.env.PI_SKIP_VERSION_CHECK === undefined) {
  process.env.PI_SKIP_VERSION_CHECK = "1";
}

// Probe the Pi version bundled in the bolt binary: spawn `<binary>
// --version` (8 s timeout) and parse the leading semver from stdout
// ("1.10.0 (Pi-Bolt 1.4.9, ...)"). The binary resolves its version from a
// SIBLING package.json at runtime; a layout that lacks that file (any bare
// "just the binary" directory) makes it print the "0.0.0" placeholder. The
// probe returns "" on spawn failure, unparseable output, or the "0.0.0"
// placeholder — a missing version is never stamped.
function probeBoltPiVersion(binaryPath) {
  try {
    const out = spawnSync(binaryPath, ["--version"], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const m = (out.stdout ?? "").match(/^(\d+\.\d+\.\d+)/);
    if (m && m[1] !== "0.0.0") return m[1];
    return "";
  } catch {
    // spawn failure (missing binary, EACCES, killed at the timeout):
    // best-effort — leave the stamp unset
    return "";
  }
}

// ---- 6. Force pi's global quietStartup + pin lastChangelogVersion ----
// Replicated best-effort from the Node launcher, with two bolt-specific
// twists:
//
//   1. The stamp value is the Pi version Pi-Bolt was BUILT ON. The release
//      ships a `pi-bolt.txt` manifest NEXT TO the `pi` binary (the fetch
//      script copies it into pi-bolt-runtime/; the official installer places
//      it in the build dir):
//        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off, built 2026-12-12"
//      The bundled pi version is in "(Pi X.Y.Z)". We read that FIRST — a
//      cheap file read, no process spawn. Only when the manifest is missing
//      or unparseable do we probe `<boltBinary> --version` — and only when a
//      stamp write would actually need a value (probe condition below).
//   2. "0.0.0" is NEVER stamped: when the binary's directory lacks the
//      sibling package.json it prints `0.0.0 (Pi-Bolt ..., ...)` as a
//      version placeholder, and stamping it would poison
//      lastChangelogVersion — pi's "What's New" would render on every
//      launch and cross-launcher stamp flapping would follow. A manifest
//      value of "0.0.0" is treated as unknown (never stamped) as well.
//
// All other stamp semantics are identical to the Node launcher's step 8
// (pre-read no-op guard, locked+atomic write via updateSettingsFile,
// malformed-file refusal naming the full path, write failures never block
// the spawn).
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

  // Manifest-first: <boltBinary-dir>/pi-bolt.txt. realpathSync so a
  // PATH-symlinked install (~/.local/bin/pi-bolt →
  // ~/.pi-bolt/pi-bolt-linux-x64/pi) resolves to the build dir where the
  // manifest actually sits; on an unresolvable path fall back to the
  // literal dirname(boltBinary).
  const manifestDir = (() => {
    try {
      return dirname(realpathSync(boltBinary));
    } catch {
      return dirname(boltBinary);
    }
  })();
  const manifestPath = join(manifestDir, "pi-bolt.txt");
  let boltPiVersion = "";
  if (existsSync(manifestPath)) {
    const m = readFileSync(manifestPath, "utf-8").match(
      /\(Pi\s+(\d+\.\d+\.\d+)\)/,
    );
    // "0.0.0" in a manifest line = unknown (baseline placeholder): never
    // stamped.
    if (m && m[1] !== "0.0.0") boltPiVersion = m[1];
  }

  // Pre-read: used ONLY to compute the no-op guard and the probe decision
  // (the existing read — same parse-no-refuse protocol as the Node
  // launcher's step 8: a malformed file makes the guard unknown → attempt
  // the write; the shared writer re-reads under the lock and REFUSES a
  // malformed file (never clobbers it)).
  let globalSettings; // undefined = missing file / malformed / non-object
  if (existsSync(globalSettingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(globalSettingsPath, "utf-8"));
      if (parsed && typeof parsed === "object") {
        globalSettings = parsed;
      }
    } catch {
      // corrupted JSON or non-object root: guard unknown, force the write
    }
  }
  const stored = globalSettings?.lastChangelogVersion;
  const storedUsable =
    typeof stored === "string" &&
    /^\d+\.\d+\.\d+$/.test(stored) &&
    stored !== "0.0.0";
  const quietOk = globalSettings?.quietStartup === true;

  // Probe ONLY when a stamp write would actually need a value AND the
  // manifest did not provide one. The probe spawns a full ~250 MB native
  // process, so the warm-launch fast path (quietOk=true + usable stored
  // version → nothing to write) never spawns at all. The two cases that DO
  // motivate a probe:
  //   1. !quietOk — the settings write happens anyway, so fetch a stamp
  //      value to write;
  //   2. !storedUsable — the stored stamp is missing or a poisoned "0.0.0"
  //      placeholder; one probe tries to fix it correctly.
  if (!boltPiVersion && (!quietOk || !storedUsable)) {
    boltPiVersion = probeBoltPiVersion(boltBinary);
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

  // footer.mode stamp — the parity side-effect the bolt launcher was missing
  // (replicates the Node launcher's step 8 second half): write
  // <agentDir>/extensions/pi-better-openai.json with footer.mode="off",
  // same locked+atomic protocol as settings.json.
  const extensionsDir = join(agentDir, "extensions");
  mkdirSync(extensionsDir, { recursive: true });
  const betterOpenAIConfigPath = join(extensionsDir, "pi-better-openai.json");
  // Pre-read: no-op guard only (skip the write when footer.mode is already
  // off). A malformed file makes the guard unknown (→ attempt the write);
  // the shared writer re-reads under the lock and REFUSES a malformed file
  // (never clobbers it) — same protocol as settings.json.
  let betterOpenAIConfig; // undefined = missing file / malformed / non-object
  if (existsSync(betterOpenAIConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(betterOpenAIConfigPath, "utf-8"));
      if (parsed && typeof parsed === "object") {
        betterOpenAIConfig = parsed;
      }
    } catch {
      // corrupted JSON or non-object root: guard unknown, force the write
    }
  }
  const footerConfig =
    betterOpenAIConfig?.footer && typeof betterOpenAIConfig.footer === "object"
      ? betterOpenAIConfig.footer
      : {};
  if (!betterOpenAIConfig || footerConfig.mode !== "off") {
    const result = await updateSettingsFile(betterOpenAIConfigPath, (doc) => {
      const footer =
        doc.footer && typeof doc.footer === "object" ? doc.footer : {};
      if (footer.mode !== "off") doc.footer = { ...footer, mode: "off" };
    });
    if (!result.ok) {
      console.error(
        "little-coder-bolt: " +
          betterOpenAIConfigPath +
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
recordPhase("settings");

// ---- 7. Spawn the native bolt binary in the user's cwd ----
// No --max-old-space-size (V8 flag, N/A for the native binary) and no
// --import preload (Node-only). The bolt binary is spawned directly with the
// same piArgs the Node launcher would pass after its Node-only prefix.
const childEnv = { ...process.env };
// The Node launcher exports the resolved cap for its Node descendants; the
// bolt tree never reads it (no V8), so we deliberately do NOT export it —
// see docs/pi-bolt-experimental.md Known gap 2.
if (LAUNCH_TIMING && !process.env.PI_TIMING) {
  childEnv.PI_TIMING = "1";
}

const child = spawn(boltBinary, piArgs, {
  stdio: subagentMode ? ["ignore", "pipe", "pipe"] : "inherit",
  cwd: process.cwd(),
  env: childEnv,
});
recordPhase("spawn");
if (LAUNCH_TIMING) {
  const t = performance.now();
  process.stderr.write(
    formatLaunchTiming({
      // Per-phase durations (deltas between successive marks), NOT
      // cumulative elapsed — same convention as the Node launcher's emit.
      // updatecheck/updateprompt are a flat 0 ms: this launcher has NO
      // update-check phase (documented divergence; zero keeps the line
      // shape comparable to the Node launcher's output for A/B reads).
      discovery: TIMING.discovery - TIMING.t0,
      updatecheck: 0,
      updateprompt: 0,
      settings: TIMING.settings - TIMING.discovery,
      spawn: TIMING.spawn - TIMING.settings,
      total: t - TIMING.t0,
    }) + "\n",
  );
}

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
