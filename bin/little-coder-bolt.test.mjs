// Suite for the reworked Pi-Bolt native launcher (bin/little-coder-bolt.mjs).
//
// Conventions mirror bin/little-coder.test.mjs exactly:
//   * fresh mkdtempSync agent dirs via PI_CODING_AGENT_DIR (the real
//     ~/.pi/agent is never touched),
//   * spawnSync(process.execPath, [launcher, ...args]) with a controlled env,
//   * rmSync(..., { recursive: true, force: true }) in every finally,
//   * the Linux-only signal test is gated on /proc (finding the launcher's
//     child relies on /proc/<pid>/task/*/children, same as the Node
//     launcher's suite).
//
// The bolt launcher spawns the NATIVE binary directly (no node_modules
// resolution), so the "binary" under test is an executable bash STUB
// (writeFile + chmod 0o755):
//   * `$1 == --version` → prints the version line probeBoltPiVersion()
//     parses (and optionally appends a marker to a log file so a test can
//     PROVE the probe (de)ran — with a real install the probe spawns a
//     ~250 MB process, so "did it run" is the interesting question);
//   * anything else     → echoes each argv element on its own line (the
//     "argv log" the composition tests assert on) and exits 0.
//
// PATH-sensitive tests run under a minimal PATH (/usr/bin:/bin, no
// `pi-bolt` there) so the PATH-scan candidate never accidentally resolves.
//
// The suite is HERMETIC against a REAL <pkgRoot>/pi-bolt-runtime/ (the docs'
// "How to try it" tells users to run scripts/fetch-pi-bolt.sh, which leaves a
// ~540 MB vendored runtime in the checkout). See "hermetic workspace" below:
// the launcher under test is a COPY of bin/ running inside a throwaway package
// root, so its vendored candidates resolve under the temp dir and the checkout
// is never renamed, moved or deleted — not for a moment, and not even when the
// run is killed. afterAll asserts that (runtime listing unchanged, no stray
// aside directories left behind) and fails the file if the suite broke it.

import { afterAll, describe, it, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_URL = "https://pi-bolt.opensec.in/install.sh";
// No `pi-bolt` on this PATH (verified: `which pi-bolt` fails) — keeps the
// PATH-scan candidate from accidentally resolving in resolution tests.
const MINIMAL_PATH = "/usr/bin:/bin";

// ---- hermetic workspace: a test-owned PACKAGE ROOT ------------------------
// Every vendored candidate the launcher resolves is <pkgRoot>/pi-bolt-runtime/...
// and pkgRoot comes from the launcher's own location (bin/..), so testing
// "a runtime exists" / "no runtime exists" used to mean renaming the developer's
// REAL pi-bolt-runtime/ (scripts/fetch-pi-bolt.sh output, ~540 MB) aside for the
// duration of the run and back again afterwards.
//
// That rename is not fixable by adding a handler. It is a two-step operation
// with a window in the middle, and the window is entered by anything that stops
// the process short of a clean exit: Ctrl-C, SIGKILL, an OOM kill, a vitest
// worker crash, a lid closing. What survives the window is the bad half — the
// bytes the launcher needs in order to boot are parked in a directory whose name
// it never looks at, so the workspace comes back unable to start bolt with no
// hint that the runtime is merely mislaid, and the recovery is a ~240 MB
// re-download plus an AOT recompile. (This is not hypothetical: it happened, and
// the aside was then deleted outright, because nothing was watching for it.)
//
// So this suite no longer renames, moves or removes anything inside the repo.
// It runs a COPY of bin/ — about 67 KB, the same bytes — inside a throwaway
// package root. Same launcher, different pkgRoot, which relocates every path a
// test needs to assert about into the temp dir: the "no vendored candidates"
// precondition becomes the state of an empty temp dir instead of an operation on
// the user's tree, and a leaked stub can only ever leak inside the temp dir.
// package.json is copied (version stamping reads it); .pi/, node_modules/ and
// AGENTS.md are symlinked, since the launcher only passes paths under them to
// the binary and never rewrites them. realpathSync because Node resolves the
// entry point's realpath, and on macOS tmpdir itself is a symlink — without it
// pkgRoot and testPkgRoot would disagree by a /private prefix.
const testPkgRoot = realpathSync(mkdtempSync(join(tmpdir(), "lc-bolt-pkg-")));
for (const rel of [
  "little-coder-bolt.mjs",
  "little-coder.mjs",
  "launcher-helpers.mjs",
  "launcher-internal.mjs",
  "update-check.mjs",
]) {
  mkdirSync(join(testPkgRoot, "bin"), { recursive: true });
  copyFileSync(join(repoRoot, "bin", rel), join(testPkgRoot, "bin", rel));
}
copyFileSync(join(repoRoot, "package.json"), join(testPkgRoot, "package.json"));
for (const rel of [".pi", "node_modules", "AGENTS.md"]) {
  if (existsSync(join(repoRoot, rel))) {
    symlinkSync(join(repoRoot, rel), join(testPkgRoot, rel), "dir");
  }
}

const BOLT_LAUNCHER = join(testPkgRoot, "bin", "little-coder-bolt.mjs");
const NODE_LAUNCHER = join(testPkgRoot, "bin", "little-coder.mjs");
/** The vendored-runtime path AS THE COPIED LAUNCHER SEES IT — always under the
 *  temp root. Tests populate or clear this; nothing here points at the repo. */
const runtimeDir = join(testPkgRoot, "pi-bolt-runtime");

// Integrity witness for the developer's real runtime, captured before any
// fixture runs: presence plus a per-entry size signature, so a deletion or a
// truncation is caught and not only a whole-directory rename.
const realRuntimeDir = join(repoRoot, "pi-bolt-runtime");
const runtimeWitness = () =>
  existsSync(realRuntimeDir)
    ? readdirSync(realRuntimeDir)
        .sort()
        .map((name) => {
          try {
            return `${name}:${statSync(join(realRuntimeDir, name)).size}`;
          } catch {
            return `${name}:unreadable`;
          }
        })
        .join("\n")
    : null;
const realRuntimeAtStart = runtimeWitness();

/** Pre-fix strays: directories this file used to park the runtime in. */
function strandedAsides() {
  return readdirSync(repoRoot)
    .filter((name) => name.startsWith("pi-bolt-runtime.test-aside-"))
    .sort();
}

afterAll(() => {
  const problems = [];

  // Witnessed FIRST, before the recovery below can legitimately change the
  // tree. This is the property the refactor exists for: while the suite runs it
  // only ever READS the developer's runtime, and a test that reaches outside the
  // temp root fails this file instead of silently eating 540 MB.
  const realRuntimeAtEnd = runtimeWitness();
  if (realRuntimeAtStart !== realRuntimeAtEnd) {
    problems.push(
      `the suite mutated ${realRuntimeDir} during the run ` +
        `(before: ${realRuntimeAtStart === null ? "absent" : "present"}, ` +
        `after: ${realRuntimeAtEnd === null ? "absent" : "present"})`,
    );
  }

  // Self-healing for strays that the pre-fix version of this file could leave
  // behind, or did: adopt one back, but only when the runtime is genuinely
  // missing. If both are present the stray is somebody's deliberate state and
  // gets reported rather than moved.
  for (const stray of strandedAsides()) {
    if (!existsSync(realRuntimeDir)) {
      renameSync(join(repoRoot, stray), realRuntimeDir);
      console.warn(
        `[bolt-suite] recovered a stranded pi-bolt runtime: ${stray} -> pi-bolt-runtime/`,
      );
    } else {
      problems.push(
        `${stray} is present alongside pi-bolt-runtime/ — a killed run of the ` +
          `pre-fix suite stranded it; move it back or delete it`,
      );
    }
  }

  // Witnessed again after recovery: the sweep check below must compare against
  // the state recovery legitimately produced, not the state the run started in.
  const postRecoveryWitness = runtimeWitness();

  // Killed runs (SIGKILL skips afterAll) leave their throwaway package roots
  // behind. They are a few KB each and harmless, but there is no reason to let
  // them pile up, so anything older than an hour goes. Recursive rm unlinks the
  // .pi / node_modules symlinks rather than following them — which is what the
  // check immediately below re-proves on the real targets.
  for (const stale of staleTestRoots()) {
    rmSync(stale, { recursive: true, force: true });
  }
  if (
    runtimeWitness() !== postRecoveryWitness ||
    !existsSync(join(repoRoot, "node_modules")) ||
    !existsSync(join(repoRoot, ".pi", "extensions"))
  ) {
    problems.push(
      "the stale-root sweep escaped its temp root (repo targets were damaged)",
    );
  }

  rmSync(testPkgRoot, { recursive: true, force: true });
  if (problems.length) throw new Error(problems.join("; "));
});

/** Temp package roots left by earlier killed runs of this suite (>1 h old). */
function staleTestRoots() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  try {
    return readdirSync(tmpdir())
      .filter((name) => name.startsWith("lc-bolt-pkg-"))
      .map((name) => join(tmpdir(), name))
      .filter((path) => {
        try {
          return statSync(path).mtimeMs < cutoff && path !== testPkgRoot;
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

// ---- stub + spawn helpers -------------------------------------------------

/**
 * Write an executable bash stub standing in for the native `pi` binary.
 *
 * @param {string} path where to create the stub
 * @param {object} [opts]
 * @param {string} [opts.versionLine] what `--version` prints (the launcher
 *   parses the LEADING semver; "0.0.0" is the baseline-CPU placeholder the
 *   launcher must never stamp).
 * @param {string|null} [opts.probeLog] file the stub appends a marker line
 *   to whenever invoked with `--version` — proves the probe ran.
 * @param {string|null} [opts.sessionLog] file the stub appends a marker
 *   line to whenever invoked for a SESSION spawn (any non-`--version`
 *   argv) — proves THIS stub was the one the launcher resolved to.
 * @param {string|null} [opts.envLog] file the stub appends the bundled
 *   workflows environment value to on each SESSION spawn.
 */
function writeStubPi(
  path,
  {
    versionLine = "1.10.0 (Pi-Bolt 1.4.9, linux-x64, JIT off)",
    probeLog = null,
    sessionLog = null,
    envLog = null,
  } = {},
) {
  const lines = ["#!/bin/bash", 'if [ "$1" = "--version" ]; then'];
  if (probeLog) lines.push(`  echo "probe-ran" >> ${JSON.stringify(probeLog)}`);
  lines.push(`  echo ${JSON.stringify(versionLine)}`, "  exit 0", "fi");
  if (sessionLog)
    lines.push(`echo "session-ran" >> ${JSON.stringify(sessionLog)}`);
  if (envLog)
    lines.push(
      `printf '%s\\n' "$LITTLE_CODER_BUNDLED_WORKFLOWS_DIR" >> ${JSON.stringify(envLog)}`,
    );
  // The real session spawn: one argv element per stdout line.
  lines.push('for a in "$@"; do printf "%s\\n" "$a"; done');
  lines.push("exit 0");
  writeFileSync(path, lines.join("\n") + "\n");
  chmodSync(path, 0o755);
}

/**
 * Hermetic env for a bolt launch: minimal PATH + agent dir + (optional)
 * binary knob. Deliberately does NOT spread process.env — a stray
 * LITTLE_CODER_BOLT_BINARY / PI_SUBAGENT_DEPTH on the dev machine must not
 * leak into these tests.
 */
/**
 * @param {{ agentDir?: string, boltBinary?: string, extraEnv?: NodeJS.ProcessEnv }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
function boltEnv({ agentDir, boltBinary, extraEnv = {} } = {}) {
  return {
    PATH: MINIMAL_PATH,
    // Keep the existing launcher fixtures offline; the cross-runtime contract
    // suite opts into update checks explicitly with a seeded cache.
    LITTLE_CODER_NO_UPDATE_CHECK: "1",
    ...(agentDir ? { PI_CODING_AGENT_DIR: agentDir } : {}),
    // The binary knob is a dev-gated test/debug hook; suites exercise it
    // with LITTLE_CODER_DEV=1, mirroring the Node launcher's
    // LITTLE_CODER_PI_ENTRY precedent.
    ...(boltBinary
      ? { LITTLE_CODER_BOLT_BINARY: boltBinary, LITTLE_CODER_DEV: "1" }
      : {}),
    ...extraEnv,
  };
}

/**
 * Run the bolt launcher synchronously; returns the spawnSync result.
 * @param {{ agentDir?: string, boltBinary?: string, args?: string[], extraEnv?: NodeJS.ProcessEnv }} [options]
 */
function launchBolt({ agentDir, boltBinary, args = [], extraEnv = {} } = {}) {
  return spawnSync(process.execPath, [BOLT_LAUNCHER, ...args], {
    cwd: testPkgRoot,
    encoding: "utf8",
    timeout: 20_000,
    env: boltEnv({ agentDir, boltBinary, extraEnv }),
  });
}

// ---- binary resolution ----------------------------------------------------

describe("bolt binary resolution", () => {
  it("honors a valid LITTLE_CODER_BOLT_BINARY (candidate #1 wins)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath);
      const agentDir = join(tmp, "agent");
      // No pi-bolt-runtime/ dir and no pi-bolt on PATH → the ONLY thing that
      // can run is the env-knob stub; the argv log proves it did.
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
        args: ["--print", "hi"],
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--no-context-files");
      expect(result.stdout).toContain("--print");
      expect(result.stdout).toContain("hi");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores LITTLE_CODER_BOLT_BINARY (with a loud warning) when LITTLE_CODER_DEV is not set", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    mkdirSync(runtimeDir, { recursive: true });
    try {
      // The knob points at a VALID existing stub, but without
      // LITTLE_CODER_DEV the dev-gated knob is IGNORED (loud warning, the
      // stub never runs): resolution falls through to the vendored
      // candidate, whose session log proves it was the binary spawned.
      const knobStub = join(tmp, "knob-stub-pi");
      writeStubPi(knobStub, { sessionLog: join(tmp, "knob-ran.log") });
      writeStubPi(join(runtimeDir, "pi"), {
        sessionLog: join(tmp, "stock-ran.log"),
      });
      const agentDir = join(tmp, "agent");
      const result = spawnSync(process.execPath, [BOLT_LAUNCHER], {
        cwd: testPkgRoot,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          PATH: MINIMAL_PATH,
          PI_CODING_AGENT_DIR: agentDir,
          // Dev-gated knob set but LITTLE_CODER_DEV absent → ignored.
          LITTLE_CODER_BOLT_BINARY: knobStub,
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      // The vendored stock stub (candidate #3) ran; the knob's stub did not.
      expect(existsSync(join(tmp, "stock-ran.log"))).toBe(true);
      expect(existsSync(join(tmp, "knob-ran.log"))).toBe(false);
      // The loud warning mirrors the Node launcher's PI_ENTRY gate wording.
      expect(result.stderr).toContain(
        "little-coder-bolt: ignoring LITTLE_CODER_BOLT_BINARY override",
      );
      expect(result.stderr).toContain("requires LITTLE_CODER_DEV=1");
      expect(result.stderr).toContain(
        "The normal binary lookup will be used for this run.",
      );
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed (exit 1) when LITTLE_CODER_DEV=1 and LITTLE_CODER_BOLT_BINARY does not exist", () => {
    // The knob is dev-gated (LITTLE_CODER_DEV=1|true|yes); without the dev
    // flag the value is IGNORED instead — see the "ignores ..." test above.
    const missing = "/nonexistent/definitely-missing-pi";
    const result = spawnSync(process.execPath, [BOLT_LAUNCHER], {
      cwd: testPkgRoot,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: MINIMAL_PATH,
        LITTLE_CODER_DEV: "1",
        LITTLE_CODER_BOLT_BINARY: missing,
      },
    });
    expect(result.status).toBe(1);
    // Names the knob AND the path, and says why it refuses to fall through.
    expect(result.stderr).toContain("LITTLE_CODER_BOLT_BINARY");
    expect(result.stderr).toContain(missing);
    expect(result.stderr).toContain("does not exist");
  });

  it("fails closed (exit 1) when LITTLE_CODER_BOLT_BINARY is a directory", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    try {
      const dir = join(tmp, "not-a-binary");
      mkdirSync(dir);
      const result = spawnSync(process.execPath, [BOLT_LAUNCHER], {
        cwd: testPkgRoot,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          PATH: MINIMAL_PATH,
          LITTLE_CODER_DEV: "1",
          LITTLE_CODER_BOLT_BINARY: dir,
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("LITTLE_CODER_BOLT_BINARY");
      expect(result.stderr).toContain(dir);
      expect(result.stderr).toContain("not a regular file");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves <pkgRoot>/pi-bolt-runtime/pi when the env knob is unset", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    // The test-owned pkgRoot starts out with no pi-bolt-runtime/ at all, so
    // this test creates the fetch-pi-bolt.sh layout (dir + `pi` binary) and
    // ALWAYS removes it: a leftover stub would change every later test's
    // resolution ladder. Being inside the temp root, a leak can no longer
    // reach the checkout even if that finally never runs.
    mkdirSync(runtimeDir, { recursive: true });
    try {
      writeStubPi(join(runtimeDir, "pi"));
      const agentDir = join(tmp, "agent");
      const result = launchBolt({ agentDir, args: ["--print", "hi"] });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      // Stub's argv echo on stdout proves candidate #2 was spawned.
      expect(result.stdout).toContain("--no-context-files");
      expect(result.stdout).toContain("--print");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers pi-bolt-runtime/pi-compiled/pi when the release versions match", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    mkdirSync(join(runtimeDir, "pi-compiled"), { recursive: true });
    try {
      writeStubPi(join(runtimeDir, "pi"));
      writeStubPi(join(runtimeDir, "pi-compiled", "pi"), {
        sessionLog: join(tmp, "compiled-ran.log"),
      });
      writeFileSync(
        join(runtimeDir, "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      writeFileSync(
        join(runtimeDir, "pi-compiled", "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      const agentDir = join(tmp, "agent");
      const result = launchBolt({ agentDir, args: ["--print", "hi"] });
      expect(result.status).toBe(0);
      // The COMPILED stub's session log proves candidate #2 was spawned
      // (not the stock stub, which has no sessionLog).
      expect(existsSync(join(tmp, "compiled-ran.log"))).toBe(true);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to the stock binary (with a note) when the compiled version mismatches", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    mkdirSync(join(runtimeDir, "pi-compiled"), { recursive: true });
    try {
      writeStubPi(join(runtimeDir, "pi"), {
        sessionLog: join(tmp, "stock-ran.log"),
      });
      writeStubPi(join(runtimeDir, "pi-compiled", "pi"), {
        sessionLog: join(tmp, "compiled-ran.log"),
      });
      writeFileSync(
        join(runtimeDir, "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      // The compiled build is from an OLDER release — it must not shadow
      // the newer vendored stock binary.
      writeFileSync(
        join(runtimeDir, "pi-compiled", "pi-bolt.txt"),
        "Pi-Bolt 1.4.8 (Pi 1.9.0), linux-x64, JIT off\n",
      );
      const agentDir = join(tmp, "agent");
      const result = launchBolt({ agentDir, args: ["--print", "hi"] });
      expect(result.status).toBe(0);
      expect(existsSync(join(tmp, "stock-ran.log"))).toBe(true);
      expect(existsSync(join(tmp, "compiled-ran.log"))).toBe(false);
      expect(result.stderr).toContain("using the stock binary");
      expect(result.stderr).toContain("compile-pi-bolt.sh");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("trusts the compiled build's own manifest when the stock manifest is missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    mkdirSync(join(runtimeDir, "pi-compiled"), { recursive: true });
    try {
      writeStubPi(join(runtimeDir, "pi"), {
        sessionLog: join(tmp, "stock-ran.log"),
      });
      // pi-bolt-runtime/pi-bolt.txt is DELIBERATELY absent (the "stock
      // binary deleted to save disk" layout the launcher documents): the
      // launcher must trust the compiled build's own manifest (its
      // `!stockVer` arm) and prefer it.
      writeStubPi(join(runtimeDir, "pi-compiled", "pi"), {
        sessionLog: join(tmp, "compiled-ran.log"),
      });
      writeFileSync(
        join(runtimeDir, "pi-compiled", "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      const agentDir = join(tmp, "agent");
      const result = launchBolt({ agentDir, args: ["--print", "hi"] });
      expect(result.status).toBe(0);
      // The COMPILED stub's session log proves candidate #2 was spawned
      // (not the stock stub, which would have left stock-ran.log).
      expect(existsSync(join(tmp, "compiled-ran.log"))).toBe(true);
      expect(existsSync(join(tmp, "stock-ran.log"))).toBe(false);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("lets LITTLE_CODER_BOLT_BINARY win even when a matching pi-compiled exists", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    mkdirSync(join(runtimeDir, "pi-compiled"), { recursive: true });
    try {
      const envStub = join(tmp, "env-stub-pi");
      writeStubPi(envStub, { sessionLog: join(tmp, "env-ran.log") });
      writeStubPi(join(runtimeDir, "pi"));
      writeStubPi(join(runtimeDir, "pi-compiled", "pi"), {
        sessionLog: join(tmp, "compiled-ran.log"),
      });
      writeFileSync(
        join(runtimeDir, "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      writeFileSync(
        join(runtimeDir, "pi-compiled", "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      const agentDir = join(tmp, "agent");
      const result = launchBolt({
        agentDir,
        boltBinary: envStub,
        args: ["--print", "hi"],
      });
      expect(result.status).toBe(0);
      // The explicit knob is candidate #1: it wins over the compiled build.
      expect(existsSync(join(tmp, "env-ran.log"))).toBe(true);
      expect(existsSync(join(tmp, "compiled-ran.log"))).toBe(false);
      // An explicit override also silences the mismatch-note path (no
      // compiled-version complaint even though versions "mismatch" the note
      // would describe — the user chose the knob knowingly).
      expect(result.stderr).not.toContain("using the stock binary");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("silences the mismatch note when LITTLE_CODER_BOLT_BINARY is set even with a version mismatch", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    mkdirSync(join(runtimeDir, "pi-compiled"), { recursive: true });
    try {
      const envStub = join(tmp, "env-stub-pi");
      writeStubPi(envStub, { sessionLog: join(tmp, "env-ran.log") });
      writeStubPi(join(runtimeDir, "pi"), {
        sessionLog: join(tmp, "stock-ran.log"),
      });
      writeStubPi(join(runtimeDir, "pi-compiled", "pi"), {
        sessionLog: join(tmp, "compiled-ran.log"),
      });
      // MISMATCHING manifests (stock 1.4.9 / compiled 1.4.8): without the
      // env knob the launcher would print the mismatch note and fall back
      // to stock — with the knob set, the note must stay silent.
      writeFileSync(
        join(runtimeDir, "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off\n",
      );
      writeFileSync(
        join(runtimeDir, "pi-compiled", "pi-bolt.txt"),
        "Pi-Bolt 1.4.8 (Pi 1.9.0), linux-x64, JIT off\n",
      );
      const agentDir = join(tmp, "agent");
      const result = launchBolt({
        agentDir,
        boltBinary: envStub,
        args: ["--print", "hi"],
      });
      expect(result.status).toBe(0);
      // The env stub is candidate #1: it ran, neither vendored stub did.
      expect(existsSync(join(tmp, "env-ran.log"))).toBe(true);
      expect(existsSync(join(tmp, "stock-ran.log"))).toBe(false);
      expect(existsSync(join(tmp, "compiled-ran.log"))).toBe(false);
      // compiledMismatchNote && !boltEnvPath → an explicit knob silences
      // the note (the user chose the override knowingly).
      expect(result.stderr).not.toContain("using the stock binary");
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves `pi-bolt` on PATH as the last candidate", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    try {
      const binDir = join(tmp, "bin");
      mkdirSync(binDir);
      writeStubPi(join(binDir, "pi-bolt"));
      const agentDir = join(tmp, "agent");
      const result = spawnSync(
        process.execPath,
        [BOLT_LAUNCHER, "--print", "hi"],
        {
          cwd: testPkgRoot,
          encoding: "utf8",
          timeout: 20_000,
          // The temp bin dir (with the `pi-bolt` stub) PREPENDED to a minimal
          // PATH: no env knob, no pi-bolt-runtime/, so only the PATH scan can
          // resolve the binary.
          env: {
            PATH: `${binDir}:${MINIMAL_PATH}`,
            PI_CODING_AGENT_DIR: agentDir,
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--no-context-files");
      expect(result.stdout).toContain("--print");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("not-found error names the searched locations and the installer URL", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-bin-"));
    try {
      // Nothing resolvable: no env knob, no pi-bolt-runtime/ in the fresh
      // test-owned package root, no pi-bolt on the minimal PATH.
      const agentDir = join(tmp, "agent");
      const result = launchBolt({ agentDir });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "could not find the Pi-Bolt native binary",
      );
      expect(result.stderr).toContain("pi-bolt-runtime/pi");
      expect(result.stderr).toContain("PATH");
      // The documented install command, verbatim.
      expect(result.stderr).toContain(INSTALL_URL);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- version stamp semantics ----------------------------------------------

describe("bolt version stamp semantics", () => {
  it("stamps quietStartup + lastChangelogVersion from the probed --version", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      const probeLog = join(tmp, "probe.log");
      writeStubPi(stubPath, { probeLog }); // default versionLine: 1.10.0
      const agentDir = join(tmp, "agent"); // fresh — launcher mkdirs it
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
        args: ["--print", "hi"],
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      // No manifest next to the stub → the --version probe must have run.
      expect(existsSync(probeLog)).toBe(true);
      const settings = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(settings).toEqual({
        quietStartup: true,
        lastChangelogVersion: "1.10.0",
      });
      const config = JSON.parse(
        readFileSync(
          join(agentDir, "extensions", "pi-better-openai.json"),
          "utf-8",
        ),
      );
      expect(config.footer.mode).toBe("off");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never stamps the 0.0.0 baseline placeholder (probe prints 0.0.0)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath, {
        versionLine: "0.0.0 (Pi-Bolt 1.4.9, linux-x64-baseline, JIT off)",
      });
      const agentDir = join(tmp, "agent");
      const result = launchBolt({ agentDir, boltBinary: stubPath });
      expect(result.status).toBe(0);
      const settings = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(settings.quietStartup).toBe(true);
      // A "0.0.0" stamp would poison lastChangelogVersion (What's New every
      // launch) — the launcher refuses to write the key at all.
      expect("lastChangelogVersion" in settings).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers the manifest next to the binary over the --version probe", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      // Manifest (pi-bolt.txt) sits NEXT TO the binary — the fetch script /
      // official installer layout. The stub's --version would lie (0.0.0)
      // and leave a probe marker behind, so both the stamp value AND the
      // probe log pin "manifest-first".
      const stubDir = join(tmp, "stub");
      mkdirSync(stubDir);
      const stubPath = join(stubDir, "pi");
      const probeLog = join(tmp, "probe.log");
      writeStubPi(stubPath, {
        versionLine: "0.0.0 (Pi-Bolt 1.4.9, linux-x64-baseline, JIT off)",
        probeLog,
      });
      writeFileSync(
        join(stubDir, "pi-bolt.txt"),
        "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64-baseline, JIT off, built 2026-12-12\n",
      );
      const agentDir = join(tmp, "agent");
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
      });
      expect(result.status).toBe(0);
      const settings = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(settings.quietStartup).toBe(true);
      expect(settings.lastChangelogVersion).toBe("1.10.0");
      // Manifest won → the expensive probe never ran.
      expect(existsSync(probeLog)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    "warm launch (quietStartup + usable stamp) skips the probe entirely",
    {
      timeout: 30_000,
    },
    () => {
      const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
      try {
        const stubPath = join(tmp, "stub-pi");
        const probeLog = join(tmp, "probe.log");
        writeStubPi(stubPath, { probeLog });
        const agentDir = join(tmp, "agent");
        mkdirSync(join(agentDir, "extensions"), { recursive: true });
        // Both stamps already current → nothing to write → nothing to probe.
        writeFileSync(
          join(agentDir, "settings.json"),
          JSON.stringify({
            quietStartup: true,
            lastChangelogVersion: "1.10.0",
          }),
        );
        writeFileSync(
          join(agentDir, "extensions", "pi-better-openai.json"),
          JSON.stringify({ footer: { mode: "off" } }),
        );
        const result = launchBolt({
          agentDir,
          boltBinary: stubPath,
        });
        expect(result.status).toBe(0);
        // The probe would have left a marker line — it never ran. This
        // marker assertion IS the guarantee that the probe did not run
        // (a wall-time bound would be flaky on loaded CI machines and
        // proves less).
        expect(existsSync(probeLog)).toBe(false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("self-heals a poisoned lastChangelogVersion=0.0.0 with a fresh probe", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath); // prints 1.10.0
      const agentDir = join(tmp, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ quietStartup: true, lastChangelogVersion: "0.0.0" }),
      );
      const result = launchBolt({ agentDir, boltBinary: stubPath });
      expect(result.status).toBe(0);
      const settings = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(settings.quietStartup).toBe(true);
      // "0.0.0" is not a usable stored version → one probe fixes it.
      expect(settings.lastChangelogVersion).toBe("1.10.0");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing settings.json keys across the stamp write", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      const probeLog = join(tmp, "probe.log");
      writeStubPi(stubPath, { probeLog }); // prints 1.10.0
      const agentDir = join(tmp, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          theme: "dark",
          quietStartup: true,
          lastChangelogVersion: "1.10.0",
        }),
      );
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
      });
      expect(result.status).toBe(0);
      const settings = JSON.parse(
        readFileSync(join(agentDir, "settings.json"), "utf-8"),
      );
      expect(settings.theme).toBe("dark");
      expect(settings.quietStartup).toBe(true);
      expect(settings.lastChangelogVersion).toBe("1.10.0");
      // Stamps already current → the probe was unnecessary and did not run.
      expect(existsSync(probeLog)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to clobber a malformed settings.json (byte-identical, path named)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath); // prints 1.10.0 → the write is actually attempted
      const agentDir = join(tmp, "agent");
      mkdirSync(agentDir, { recursive: true });
      const settingsPath = join(agentDir, "settings.json");
      const corrupt = "{not json";
      writeFileSync(settingsPath, corrupt);
      const result = launchBolt({ agentDir, boltBinary: stubPath });
      // Spawn proceeds — the refusal is write-only, startup never blocks.
      expect(result.status).toBe(0);
      expect(readFileSync(settingsPath, "utf-8")).toBe(corrupt);
      // The refusal line names the FULL path of the file it refused.
      expect(result.stderr).toContain(settingsPath);
      expect(result.stderr).toContain("is malformed JSON");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to clobber a malformed pi-better-openai.json (byte-identical, path named)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-stamp-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath);
      const agentDir = join(tmp, "agent");
      const extensionsDir = join(agentDir, "extensions");
      mkdirSync(extensionsDir, { recursive: true });
      const configPath = join(extensionsDir, "pi-better-openai.json");
      const corrupt = "{not json";
      writeFileSync(configPath, corrupt);
      const result = launchBolt({ agentDir, boltBinary: stubPath });
      // No crash; the corrupt file is left untouched.
      expect(result.status).toBe(0);
      expect(readFileSync(configPath, "utf-8")).toBe(corrupt);
      expect(result.stderr).toContain(configPath);
      expect(result.stderr).toContain("is malformed JSON");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- argv composition ------------------------------------------------------

describe("bolt argv composition", () => {
  // The stub echoes each argv element on its own line → result.stdout split
  // on "\n" IS the argv the launcher handed to the binary.
  /**
   * @param {import("node:child_process").SpawnSyncReturns<string>} result
   * @returns {string[]}
   */
  const argvOf = (result) => result.stdout.trim().split("\n");

  it("forwards the composed pi argv in order (base flags → prompt → extensions → user args)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-argv-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath);
      const agentDir = join(tmp, "agent");
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
        args: ["--print", "hi"],
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const argv = argvOf(result);
      /** @param {string} f */
      const idx = (f) => argv.indexOf(f);

      expect(argv[0]).toBe("--no-context-files");
      expect(idx("--no-extensions")).toBeGreaterThan(0);
      const spIdx = idx("--system-prompt");
      expect(spIdx).toBeGreaterThan(idx("--no-extensions"));
      expect(argv[spIdx + 1]).toBe(join(testPkgRoot, "AGENTS.md"));
      // At least one --extension arg (bundled + package extensions).
      const extIdx = idx("--extension");
      expect(extIdx).toBeGreaterThan(spIdx);
      expect(argv[extIdx + 1].length).toBeGreaterThan(0);
      // User args come last, in order.
      const printIdx = idx("--print");
      expect(printIdx).toBeGreaterThan(extIdx);
      expect(argv[printIdx + 1]).toBe("hi");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("strips --no-update-check before forwarding", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-argv-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath);
      const agentDir = join(tmp, "agent");
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
        args: ["--no-update-check", "--print", "hi"],
      });
      expect(result.status).toBe(0);
      const argv = argvOf(result);
      expect(argv).toContain("--print");
      expect(argv).toContain("hi");
      expect(argv).not.toContain("--no-update-check");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exports the bundled workflows dir without overwriting an explicit value", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-env-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      const envLog = join(tmp, "bundled-env.log");
      writeStubPi(stubPath, { envLog });
      const agentDir = join(tmp, "agent");
      const first = launchBolt({ agentDir, boltBinary: stubPath });
      expect(first.status).toBe(0);
      const custom = join(tmp, "custom-workflows");
      const second = launchBolt({
        agentDir,
        boltBinary: stubPath,
        extraEnv: { LITTLE_CODER_BUNDLED_WORKFLOWS_DIR: custom },
      });
      expect(second.status).toBe(0);
      expect(readFileSync(envLog, "utf8").trim().split("\n")).toEqual([
        join(testPkgRoot, ".pi", "workflows"),
        custom,
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- timing + signals ------------------------------------------------------

describe("bolt timing + signals", () => {
  it("emits a launch-timing line on stderr under LITTLE_CODER_TIMING=1", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-timing-"));
    try {
      const stubPath = join(tmp, "stub-pi");
      writeStubPi(stubPath);
      const agentDir = join(tmp, "agent");
      const result = launchBolt({
        agentDir,
        boltBinary: stubPath,
        extraEnv: { LITTLE_CODER_TIMING: "1" },
      });
      expect(result.status).toBe(0);
      // The fixture disables the update check, so both update phases are zero;
      // the shared helper still records the same phase shape as Node.
      expect(result.stderr).toMatch(
        /little-coder launch timing: discovery=\d+ms updatecheck=\d+ms updateprompt=\d+ms settings=\d+ms spawn=\d+ms total=\d+ms/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---- fatal-signal propagation (child dies by signal → launcher re-raises
// itself with that signal) ----
// Mirrors the Node launcher suite's SIGKILL test semantics verbatim: SIGKILL
// is uncatchable, so the child dies BY the signal regardless of any handlers
// (the stub ignores INT/TERM/HUP anyway). SIGKILL → child close(code=null,
// signal="SIGKILL") → the launcher must drop its forwarders BEFORE re-raising
// the signal on itself, else the still-attached forwarder would swallow it
// and the launcher would exit 0. Re-raised SIGKILL → OS exit status
// 137 = 128 + 9 (node reports code=null, signal="SIGKILL").
describe.skipIf(!existsSync("/proc"))(
  "bolt fatal-signal propagation (Linux-only)",
  () => {
    // The launcher's only child is the stub binary itself; return its pid
    // from /proc/<pid>/task/*/children (the stub is bash, so — unlike the
    // Node suite's helper — no comm=="node" filter is needed).
    /**
     * @param {number} pid
     * @returns {number | null}
     */
    function firstChildOf(pid) {
      try {
        for (const t of readdirSync(`/proc/${pid}/task`)) {
          for (const c of readFileSync(
            `/proc/${pid}/task/${t}/children`,
            "utf-8",
          )
            .trim()
            .split(/\s+/)
            .filter(Boolean)) {
            return Number(c);
          }
        }
      } catch {
        /* launcher raced away */
      }
      return null;
    }

    it(
      "exits 137 (128+SIGKILL) when the bolt child dies of SIGKILL",
      { timeout: 20_000 },
      async () => {
        const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-sig-"));
        const agentDir = join(tmp, "agent");
        // Stub that IGNORES INT/TERM/HUP and then stays alive.
        //
        // Two subtleties, both verified the hard way:
        //
        // 1. The `--version` branch MUST answer instantly. With a fresh
        //    agentDir the launcher runs its version probe
        //    (spawnSync(stub, ["--version"], timeout: 8000) — bin/
        //    little-coder-bolt.mjs "Probe the Pi version"). A stub that
        //    treats --version like a session spawn would `sleep 30` there;
        //    the probe's timeout kill sends SIGTERM, which this stub
        //    IGNORES (inherited from `trap '' TERM`) → the probe child
        //    outlives the 8 s timeout, and the /proc child the test finds
        //    and SIGKILLs is the PROBE's child, not the session's. The
        //    launcher would then spawn the real session stub and wait for
        //    it — alive and well — until the test times out.
        //
        // 2. `exec` (NOT a plain `sleep 30`) matters: a forked sleep would
        //    be a grandchild that inherits the piped stdio fds (this test
        //    spawns the launcher with piped stdio). After the stub dies of
        //    SIGKILL, that grandchild would hold the pipe write-ends open
        //    for up to 30 s, delaying the stdio-bound "close" events on
        //    BOTH ends. exec keeps the launcher's child a SINGLE process.
        const stubPath = join(tmp, "stub-signal");
        writeFileSync(
          stubPath,
          [
            "#!/bin/bash",
            'if [ "$1" = "--version" ]; then',
            '  echo "1.10.0 (Pi-Bolt 1.4.9, linux-x64, JIT off)"',
            "  exit 0",
            "fi",
            'for a in "$@"; do printf "%s\\n" "$a"; done',
            "trap '' INT TERM HUP",
            "exec sleep 30",
          ].join("\n") + "\n",
        );
        chmodSync(stubPath, 0o755);
        /** @type {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable> | undefined} */
        let launcher;
        /** @type {number | null} */
        let childPid = null;
        try {
          launcher = spawn(process.execPath, [BOLT_LAUNCHER], {
            cwd: testPkgRoot,
            stdio: ["ignore", "pipe", "pipe"],
            env: boltEnv({ agentDir, boltBinary: stubPath }),
          });
          const launcherPid = launcher.pid;
          if (launcherPid === undefined)
            throw new Error("bolt launcher did not expose a pid");
          // Drain stdio — a full pipe can hang the child and the close never
          // fires.
          launcher.stdout.resume();
          launcher.stderr.resume();
          const activeLauncher = launcher;

          // Wait for the SESSION stub's argv echo on the launcher's stdout
          // before looking for its child. This matters: with a fresh
          // agentDir the launcher first runs the --version probe
          // (spawnSync — its child's output is CAPTURED, never reaching the
          // launcher's stdout). If we polled /proc immediately we could
          // catch the probe's child in its ~10 ms lifetime and SIGKILL the
          // wrong process; the launcher would then spawn the real session
          // stub, which would sleep on, and the test would time out. The
          // argv echo proves the session child is the one now running.
          await new Promise((resolve) => {
            if (activeLauncher.exitCode !== null) return resolve(undefined);
            activeLauncher.stdout.once("data", resolve);
            activeLauncher.once("exit", resolve); // don't deadlock if it died
          });

          const t0 = Date.now();
          while (Date.now() - t0 < 5_000) {
            if (launcher.exitCode !== null)
              throw new Error(
                `launcher exited before the stub child appeared (code ${launcher.exitCode}, signal ${launcher.signalCode})`,
              );
            childPid = firstChildOf(launcherPid);
            if (childPid) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!childPid)
            throw new Error("stub child never appeared within 5 s");

          process.kill(childPid, "SIGKILL");
          const [code, signal] = await new Promise((resolve) =>
            activeLauncher.on("close", (c, s) => resolve([c, s])),
          );
          // The launcher re-raises the fatal signal on itself → it dies BY
          // SIGKILL (node reports code=null, signal="SIGKILL"; the OS exit
          // status is 137 = 128 + 9).
          expect(code).toBeNull();
          expect(signal).toBe("SIGKILL");
        } finally {
          // No-op if the stub already exited.
          if (childPid) {
            try {
              process.kill(childPid, "SIGKILL");
            } catch {
              /* already gone */
            }
          }
          launcher?.kill("SIGKILL");
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    );
  },
);

// ---- explicit two-launcher agentDir parity ---------------------------------
// Default directory separation is covered by pi-bolt-runtime-contract.test.mjs.
// This test pins the opposite, intentional case: an explicitly supplied
// PI_CODING_AGENT_DIR is honored by both launchers, even when both use it.

describe("two-launcher explicit agentDir parity", () => {
  it(
    "Node-launcher --help then bolt launch converge on the same agentDir stamps",
    { timeout: 60_000 },
    () => {
      const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-parity-"));
      try {
        const sharedAgentDir = join(tmp, "shared-agent");
        // 1) The Node launcher: --help is fast and side-effect-only in this
        //    checkout (the Node suite pins it); it stamps quietStartup +
        //    lastChangelogVersion (from the bundled pi package.json) and
        //    footer.mode=off into the explicitly shared agentDir.
        const nodeResult = spawnSync(
          process.execPath,
          [NODE_LAUNCHER, "--help"],
          {
            cwd: testPkgRoot,
            encoding: "utf8",
            timeout: 30_000,
            env: {
              ...process.env,
              LITTLE_CODER_NO_UPDATE_CHECK: "1",
              PI_CODING_AGENT_DIR: sharedAgentDir,
            },
          },
        );
        expect(nodeResult.error).toBeUndefined();
        expect(nodeResult.status).toBe(0);

        // 2) The bolt launcher against the SAME explicitly supplied agentDir
        //    with a passing stub; the override must not be replaced by the
        //    Bolt default.
        const stubPath = join(tmp, "stub-pi");
        writeStubPi(stubPath); // prints 1.10.0
        const result = launchBolt({
          agentDir: sharedAgentDir,
          boltBinary: stubPath,
          args: ["--print"],
        });
        expect(result.status).toBe(0);

        // Both side-effect files must now exist in the shared agentDir,
        // stamped by whichever launcher wrote them last.
        const settingsPath = join(sharedAgentDir, "settings.json");
        expect(existsSync(settingsPath)).toBe(true);
        const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
        expect(settings.quietStartup).toBe(true);
        expect(typeof settings.lastChangelogVersion).toBe("string");
        // A valid non-0.0.0 semver — never a baseline placeholder.
        expect(/^\d+\.\d+\.\d+$/.test(settings.lastChangelogVersion)).toBe(
          true,
        );
        expect(settings.lastChangelogVersion).not.toBe("0.0.0");
        const configPath = join(
          sharedAgentDir,
          "extensions",
          "pi-better-openai.json",
        );
        expect(existsSync(configPath)).toBe(true);
        const config = JSON.parse(readFileSync(configPath, "utf-8"));
        expect(config.footer.mode).toBe("off");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});

// Directly signal the bolt launcher parent (not just its native child) to pin
// the same SIGINT/SIGTERM/SIGHUP forwarding used by the Node launcher.
describe.skipIf(!existsSync("/proc"))(
  "bolt parent signal forwarding (Linux-only)",
  () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      it(
        `forwards ${signal} sent to the bolt launcher parent`,
        { timeout: 20_000 },
        async () => {
          const tmp = mkdtempSync(join(tmpdir(), "lc-bolt-parent-sig-"));
          const agentDir = join(tmp, "agent");
          const readyFile = join(tmp, "ready");
          const signalLog = join(tmp, "signals.log");
          const stubPath = join(tmp, "stub-pi");
          const nodeStubPath = join(tmp, "stub-pi.mjs");
          writeFileSync(
            nodeStubPath,
            `import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  console.log("1.10.0 (Pi-Bolt 1.4.9, linux-x64, JIT off)");
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    appendFileSync(process.env.LC_SIGNAL_LOG, sig + "\\n");
    process.exit(0);
  });
}
writeFileSync(process.env.LC_READY_FILE, String(process.pid));
setInterval(() => {}, 1000);
`,
          );
          // exec replaces the wrapper with Node, so the signal traps and the
          // ready-file pid both belong to the actual session child.
          writeFileSync(
            stubPath,
            `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(nodeStubPath)} "$@"\n`,
          );
          chmodSync(stubPath, 0o755);
          /** @type {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable> | undefined} */
          let launcher;
          /** @type {number | null} */
          let childPid = null;
          try {
            launcher = spawn(process.execPath, [BOLT_LAUNCHER], {
              cwd: testPkgRoot,
              stdio: ["ignore", "pipe", "pipe"],
              env: boltEnv({
                agentDir,
                boltBinary: stubPath,
                extraEnv: {
                  LC_READY_FILE: readyFile,
                  LC_SIGNAL_LOG: signalLog,
                },
              }),
            });
            const launcherPid = launcher.pid;
            if (launcherPid === undefined)
              throw new Error("bolt launcher did not expose a pid");
            launcher.stdout.resume();
            launcher.stderr.resume();
            const activeLauncher = launcher;
            const closed = new Promise((resolve) =>
              activeLauncher.once("close", (code, sig) => resolve([code, sig])),
            );

            const deadline = Date.now() + 5_000;
            while (!existsSync(readyFile)) {
              if (launcher.exitCode !== null || launcher.signalCode !== null) {
                throw new Error(
                  "bolt launcher exited before the stub was ready",
                );
              }
              if (Date.now() > deadline) {
                throw new Error("bolt stub did not become ready within 5 s");
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            childPid = Number(readFileSync(readyFile, "utf8"));
            await new Promise((resolve) => setTimeout(resolve, 50));
            process.kill(launcherPid, signal);
            const [code, sig] = await closed;
            expect(code).toBe(0);
            expect(sig).toBeNull();
            expect(readFileSync(signalLog, "utf8").trim()).toBe(signal);
          } finally {
            if (childPid) {
              try {
                process.kill(childPid, "SIGKILL");
              } catch {
                // already gone
              }
            }
            launcher?.kill("SIGKILL");
            rmSync(tmp, { recursive: true, force: true });
          }
        },
      );
    }
  },
);
