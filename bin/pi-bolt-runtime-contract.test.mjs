// Cross-runtime launcher contract tests for the experimental Pi-Bolt path.
//
// The Node launcher can preload the shared subprocess registry and applies the
// Node heap cap. The native Bolt child cannot use that Node preload or V8 flag;
// these tests pin that boundary explicitly instead of allowing the two launch
// paths to drift silently. They also pin the runtime-specific pi version
// stamps, the shared little-coder update phase, and shared agent-dir resolution.

import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const testPkgRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "lc-runtime-contract-pkg-")),
);
const NODE_LAUNCHER = join(testPkgRoot, "bin", "little-coder.mjs");
const BOLT_LAUNCHER = join(testPkgRoot, "bin", "little-coder-bolt.mjs");
const PROBE_PREFIX = "LC_RUNTIME_PROBE:";
const SUBPROCESS_MODULE = pathToFileURL(
  join(repoRoot, ".pi", "extensions", "_shared", "subprocess.ts"),
).href;

// Run copied launchers inside a disposable package root. This keeps the real
// vendored Pi-Bolt runtime and all user state out of the test fixtures.
for (const rel of [
  "little-coder.mjs",
  "little-coder-bolt.mjs",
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

afterAll(() => {
  rmSync(testPkgRoot, { recursive: true, force: true });
});

/** @param {string} path */
function writeRuntimeProbe(path) {
  writeFileSync(
    path,
    `import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
const { listSubprocesses } = await import(process.env.LC_SUBPROCESS_MODULE);
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
const report = {
  // Node intentionally leaves the variable unset by default; report pi's
  // effective default so the same probe works for both runtimes.
  agentDir:
    process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
  agentDirEnv: process.env.PI_CODING_AGENT_DIR ?? null,
  capEnv: process.env.LITTLE_CODER_MAX_OLD_SPACE_MB ?? null,
  execArgv: process.execArgv,
  tracked: listSubprocesses().length,
};
process.stdout.write(${JSON.stringify(PROBE_PREFIX)} + JSON.stringify(report) + "\\n", () => {
  child.kill("SIGKILL");
});
`,
  );
}

/**
 * @param {string} path
 * @param {string} probePath
 */
function writeBoltWrapper(path, probePath) {
  writeFileSync(
    path,
    [
      "#!/bin/bash",
      'if [ "$1" = "--version" ]; then',
      '  echo "1.10.0 (Pi-Bolt 1.4.9, linux-x64, JIT off)"',
      "  exit 0",
      "fi",
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(probePath)} "$@"`,
    ].join("\n") + "\n",
  );
  chmodSync(path, 0o755);
}

function makeFixture() {
  const tmp = mkdtempSync(join(tmpdir(), "lc-runtime-contract-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  const probe = join(tmp, "runtime-probe.mjs");
  const bolt = join(tmp, "bolt-pi");
  writeRuntimeProbe(probe);
  writeBoltWrapper(bolt, probe);
  return { tmp, home, probe, bolt };
}

/**
 * @param {"node" | "bolt"} runtime
 * @param {{ tmp: string, home: string, probe: string, bolt: string }} fixture
 * @param {{ agentDir?: string, update?: boolean, extraEnv?: NodeJS.ProcessEnv }} [options]
 */
function launch(
  runtime,
  fixture,
  { agentDir, update = false, extraEnv = {} } = {},
) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: fixture.home,
    LITTLE_CODER_DEV: "1",
    LITTLE_CODER_NO_UPDATE_CHECK: "1",
    LC_SUBPROCESS_MODULE: SUBPROCESS_MODULE,
    ...extraEnv,
  };
  if (agentDir !== undefined) env.PI_CODING_AGENT_DIR = agentDir;
  if (update) delete env.LITTLE_CODER_NO_UPDATE_CHECK;

  const launcher = runtime === "node" ? NODE_LAUNCHER : BOLT_LAUNCHER;
  if (runtime === "node") env.LITTLE_CODER_PI_ENTRY = fixture.probe;
  else env.LITTLE_CODER_BOLT_BINARY = fixture.bolt;

  return spawnSync(process.execPath, [launcher, "--print", "contract"], {
    cwd: testPkgRoot,
    env,
    encoding: "utf8",
    timeout: 20_000,
  });
}

/**
 * @param {import("node:child_process").SpawnSyncReturns<string>} result
 * @returns {{tracked: number, execArgv: string[], capEnv: string | null, agentDir: string, agentDirEnv: string | null}}
 */
function readProbe(result) {
  const line = `${result.stdout}\n${result.stderr}`
    .split("\n")
    .find((value) => value.startsWith(PROBE_PREFIX));
  expect(line, "runtime probe did not report").toBeDefined();
  if (line === undefined) throw new Error("runtime probe did not report");
  return /** @type {ReturnType<typeof readProbe>} */ (
    JSON.parse(line.slice(PROBE_PREFIX.length))
  );
}

/** @param {string} agentDir */
function readSettings(agentDir) {
  return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
}

describe.skipIf(process.platform === "win32")(
  "Node + Pi-Bolt runtime contract",
  () => {
    it("pins child tracking, heap caps, and the shared default agent dir", () => {
      const fixture = makeFixture();
      try {
        // Node receives the explicit cap; Bolt receives no cap knob and must
        // not invent a Node-only flag or resolved environment value.
        const nodeResult = launch("node", fixture, {
          extraEnv: { LITTLE_CODER_MAX_OLD_SPACE_MB: "1234" },
        });
        const boltResult = launch("bolt", fixture);
        expect(nodeResult.error).toBeUndefined();
        expect(boltResult.error).toBeUndefined();
        expect(nodeResult.status).toBe(0);
        expect(boltResult.status).toBe(0);

        const node = readProbe(nodeResult);
        const bolt = readProbe(boltResult);
        // The preload wraps spawn in the Node child. The Bolt wrapper runs
        // the same probe without that preload, so its registry stays empty.
        expect(node.tracked).toBe(1);
        expect(bolt.tracked).toBe(0);
        expect(node.execArgv).toContain("--max-old-space-size=1234");
        expect(
          bolt.execArgv.some((arg) => arg.startsWith("--max-old-space-size=")),
        ).toBe(false);
        expect(node.capEnv).toBe("1234");
        expect(bolt.capEnv).toBeNull();

        const nodeAgentDir = join(fixture.home, ".pi", "agent");
        const boltAgentDir = nodeAgentDir;
        expect(node.agentDir).toBe(nodeAgentDir);
        expect(bolt.agentDir).toBe(boltAgentDir);
        expect(node.agentDirEnv).toBeNull();
        expect(bolt.agentDirEnv).toBe(boltAgentDir);
        expect(nodeAgentDir).toBe(boltAgentDir);
        expect(existsSync(join(nodeAgentDir, "settings.json"))).toBe(true);
        expect(existsSync(join(boltAgentDir, "settings.json"))).toBe(true);
        // Both runtimes write the shared settings file; the Bolt stamp is
        // the final value after the two launchers run in succession.
        expect(readSettings(nodeAgentDir).quietStartup).toBe(true);
        expect(readSettings(boltAgentDir).quietStartup).toBe(true);
        expect(readSettings(boltAgentDir).lastChangelogVersion).toBe("1.10.0");
      } finally {
        rmSync(fixture.tmp, { recursive: true, force: true });
      }
    });

    it(
      "honors isolated overrides and shares update checks without sharing pi stamps",
      { timeout: 60_000 },
      () => {
        const fixture = makeFixture();
        try {
          const nodeAgentDir = join(fixture.tmp, "node-isolated");
          const boltAgentDir = join(fixture.tmp, "bolt-isolated");
          const xdgCache = join(fixture.tmp, "cache");
          const cacheDir = join(xdgCache, "little-coder");
          mkdirSync(cacheDir, { recursive: true });
          writeFileSync(
            join(cacheDir, "version-check.json"),
            JSON.stringify({ checkedAt: Date.now(), latest: "999.0.0" }),
          );

          const nodeResult = launch("node", fixture, {
            agentDir: nodeAgentDir,
            update: true,
            extraEnv: { XDG_CACHE_HOME: xdgCache },
          });
          const boltResult = launch("bolt", fixture, {
            agentDir: boltAgentDir,
            update: true,
            extraEnv: { XDG_CACHE_HOME: xdgCache },
          });
          expect(nodeResult.status).toBe(0);
          expect(boltResult.status).toBe(0);
          // A fresh cache is read without network access. Both launchers use
          // the same little-coder update policy and emit the same notice.
          for (const result of [nodeResult, boltResult]) {
            expect(result.stderr).toContain(
              "little-coder v999.0.0 is available",
            );
          }

          const node = readProbe(nodeResult);
          const bolt = readProbe(boltResult);
          expect(node.agentDir).toBe(nodeAgentDir);
          expect(bolt.agentDir).toBe(boltAgentDir);
          const nodePiVersion = JSON.parse(
            readFileSync(
              join(
                repoRoot,
                "node_modules",
                "@earendil-works",
                "pi-coding-agent",
                "package.json",
              ),
              "utf8",
            ),
          ).version;
          expect(readSettings(boltAgentDir).lastChangelogVersion).toBe(
            "1.10.0",
          );

          // The dev pi-entry stub deliberately has no bundled version. Use the
          // real bundled entry for the Node half of the version-stamp contract;
          // --help skips the update phase and keeps this check hermetic.
          const realNodeResult = spawnSync(
            process.execPath,
            [NODE_LAUNCHER, "--help"],
            {
              cwd: testPkgRoot,
              encoding: "utf8",
              timeout: 30_000,
              env: {
                PATH: "/usr/bin:/bin",
                HOME: fixture.home,
                LITTLE_CODER_NO_UPDATE_CHECK: "1",
                PI_CODING_AGENT_DIR: nodeAgentDir,
                XDG_CACHE_HOME: xdgCache,
              },
            },
          );
          expect(realNodeResult.error).toBeUndefined();
          expect(realNodeResult.status).toBe(0);
          expect(readSettings(nodeAgentDir).lastChangelogVersion).toBe(
            nodePiVersion,
          );
        } finally {
          rmSync(fixture.tmp, { recursive: true, force: true });
        }
      },
    );
  },
);
