// Hermetic tests for scripts/compile-pi-bolt.sh.
//
// Harness shape (per test):
//   <tmp>/scripts/compile-pi-bolt.sh   <- copy of the real script, so its
//                                         REPO="$(dirname $0)/.." logic
//                                         lands in <tmp>/
//   <tmp>/package.json                 <- copy of the REAL repo's
//                                         package.json, so the
//                                         littleCoder.packages parsing is
//                                         exercised for real
//   <tmp>/.pi/extensions/<name>/       <- seeded fake extension dirs
//   <tmp>/node_modules/<pkg>/          <- one fake installed npm package
//                                         (the rest of littleCoder.packages
//                                         hits the "not installed" warning)
//   <tmp>/pi-bolt-runtime/pi           <- mock stock binary
//   <tmp>/mock-stock.log               <- mock's argv / env / farm listing log
//
// The mock stock binary logs its argv and the PI_CODING_AGENT_DIR it was
// given to <tmp>/mock-stock.log and, when invoked as `compile --out DIR`,
// materializes the release output contract the launcher's candidate-#2
// preference silently depends on: DIR/pi (an executable printing
// "mock-compiled-pi"), DIR/pi-bolt.txt (the release manifest the
// launcher's version-match gate reads), and DIR/package.json. It also
// dumps the extensions-farm listing (name -> symlink target) into the
// log at compile time, so farm-content tests can assert without racing
// the script's trap cleanup of the scratch dir.
//
// Runs use PI_BOLT_BUILD_HOME=<tmp>/builds and a fake HOME=<tmp>/home so
// the script's real ~/.pi-bolt-builds default is never touched. The
// spawned env is built from scratch (PATH, HOME, PI_BOLT_BUILD_HOME,
// MOCK_LOG) — no PI_BOLT_* / LITTLE_CODER_* developer exports are
// forwarded.

import { describe, it, expect } from "vitest";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  rmSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repoRoot = join(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SCRIPT = join(repoRoot, "scripts", "compile-pi-bolt.sh");
const REAL_PKG = join(repoRoot, "package.json");

// The release manifest the mock compiler emits next to the executable —
// the launcher reads pi-compiled/pi-bolt.txt for its version-match gate,
// so this suite is the signal that the output contract still holds.
const MANIFEST =
  "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off, built 2026-12-12";
const COMPILED_PKG_JSON =
  '{"name":"@earendil-works/pi-coding-agent","version":"1.10.0"}\n';
const FAKE_PI_BODY = "#!/bin/sh\necho mock-compiled-pi\n";

// Mock stock binary source. Written with unbraced bash variables so the JS
// template literal needs no $-escaping except one escaped
// \${PI_CODING_AGENT_DIR:-<unset>} below; printf format strings use \\n in
// this JS source, which land in the mock file as \n (interpreted by bash
// printf as newline). No backticks inside (they would close the JS
// template literal).
const MOCK_STOCK_PI = `#!/usr/bin/env bash
# Mock Pi-Bolt stock binary for the compile-pi-bolt.sh tests. Logs argv +
# PI_CODING_AGENT_DIR to $MOCK_LOG; for "compile --out DIR" materializes
# the release output contract (DIR/pi, DIR/pi-bolt.txt, DIR/package.json)
# and dumps the extensions-farm listing into the log.
log="$MOCK_LOG"
if [ -z "$log" ]; then
  echo "mock pi: MOCK_LOG not set" >&2
  exit 1
fi
printf 'args: %s\\n' "$*" >> "$log"
printf 'PI_CODING_AGENT_DIR: %s\\n' "\${PI_CODING_AGENT_DIR:-<unset>}" >> "$log"

if [ "$1" != "compile" ]; then
  echo "mock pi: unexpected invocation: $*" >&2
  exit 1
fi

out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--out" ]; then out="$a"; fi
  prev="$a"
done
if [ -z "$out" ]; then
  echo "mock pi: compile without --out DIR" >&2
  exit 1
fi

mkdir -p "$out"
printf '#!/bin/sh\\necho mock-compiled-pi\\n' > "$out/pi"
chmod +x "$out/pi"
printf 'Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off, built 2026-12-12\\n' > "$out/pi-bolt.txt"
printf '{"name":"@earendil-works/pi-coding-agent","version":"1.10.0"}\\n' > "$out/package.json"

farm="$PI_CODING_AGENT_DIR/extensions"
for e in "$farm"/*; do
  name="$(basename "$e")"
  if [ -L "$e" ]; then
    printf 'farm-entry: %s -> %s\\n' "$name" "$(readlink "$e")" >> "$log"
  else
    printf 'farm-entry: %s (not a symlink)\\n' "$name" >> "$log"
  fi
done
exit 0
`;

// ---- harness ---------------------------------------------------------------

class Harness {
  constructor() {
    this.tmp = mkdtempSync(join(tmpdir(), "compile-pi-bolt-test-"));

    // <tmp>/scripts/compile-pi-bolt.sh <- copy of the real script, so its
    // dirname-based REPO resolution lands in <tmp>/.
    const scriptsDir = join(this.tmp, "scripts");
    mkdirSync(scriptsDir);
    this.scriptPath = join(scriptsDir, "compile-pi-bolt.sh");
    writeFileSync(this.scriptPath, readFileSync(REAL_SCRIPT));
    chmodSync(this.scriptPath, 0o755);

    // The REAL repo's package.json so littleCoder.packages parsing is
    // exercised for real (scoped + unscoped names in the list).
    writeFileSync(join(this.tmp, "package.json"), readFileSync(REAL_PKG));

    // Fake HOME + build home: the script's $HOME/.pi-bolt-builds default is
    // never reachable (PI_BOLT_BUILD_HOME is set too).
    this.homeDir = join(this.tmp, "home");
    mkdirSync(this.homeDir);
    this.buildHome = join(this.tmp, "builds");
    mkdirSync(this.buildHome);

    this.runtimeDir = join(this.tmp, "pi-bolt-runtime");
    this.finalOut = join(this.runtimeDir, "pi-compiled");
    this.scratch = join(this.tmp, ".pi-bolt-compile-scratch");
    this.logPath = join(this.tmp, "mock-stock.log");

    const realPkgs = JSON.parse(readFileSync(REAL_PKG, "utf8")).littleCoder;
    this.packages = realPkgs.packages;
    this.firstPackage = this.packages[0];
  }

  /** Install the mock stock binary at <tmp>/pi-bolt-runtime/pi. */
  stock() {
    mkdirSync(this.runtimeDir, { recursive: true });
    const bin = join(this.runtimeDir, "pi");
    writeFileSync(bin, MOCK_STOCK_PI);
    chmodSync(bin, 0o755);
    return bin;
  }

  /** Seed a fake extension dir <tmp>/.pi/extensions/<name>/index.ts. */
  extension(name, body = "// fake extension\nexport {};\n") {
    const dir = join(this.tmp, ".pi", "extensions", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.ts"), body);
    return dir;
  }

  /** Seed a fake installed npm package <tmp>/node_modules/<pkg>/. */
  nodePackage(pkg) {
    const dir = join(this.tmp, "node_modules", pkg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"name":"' + pkg + '"}\n');
    return dir;
  }

  /**
   * Run the script. Env is built from scratch — PATH (bash/node/sed/
   * coreutils), fake HOME, PI_BOLT_BUILD_HOME, MOCK_LOG — so no
   * developer-exported PI_BOLT_* / LITTLE_CODER_* var can leak in.
   */
  run(extraEnv = {}) {
    return spawnSync("bash", [this.scriptPath], {
      cwd: this.tmp,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: this.homeDir,
        PI_BOLT_BUILD_HOME: this.buildHome,
        MOCK_LOG: this.logPath,
        ...extraEnv,
      },
    });
  }

  /** The mock stock binary's log (argv lines, env lines, farm entries). */
  log() {
    if (!existsSync(this.logPath)) return "";
    return readFileSync(this.logPath, "utf8");
  }

  /** farm-entry lines the mock logged at compile time. */
  farmEntries() {
    return this.log()
      .split("\n")
      .filter((l) => l.startsWith("farm-entry: "));
  }

  cleanup() {
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

/** @scope/name -> scope-name (the script's sed sanitization). */
function sanitize(pkg) {
  return pkg.replace(/^@/, "").replace(/\//g, "-");
}

// ---- tests -----------------------------------------------------------------

describe("compile-pi-bolt.sh", () => {
  it("refuses to run without the stock binary (points at fetch-pi-bolt.sh)", () => {
    const h = new Harness();
    try {
      // No <tmp>/pi-bolt-runtime/pi at all.
      const r = h.run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("not found");
      expect(r.stderr).toContain("fetch-pi-bolt.sh");
      expect(r.stderr).toContain(join(h.tmp, "pi-bolt-runtime", "pi"));
      // Nothing was built or moved.
      expect(existsSync(h.finalOut)).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("happy path: emits the launcher's output contract in pi-compiled/ and trap-cleans scratch + build dir", () => {
    const h = new Harness();
    try {
      h.stock();
      h.extension("fake-ext");
      h.nodePackage(h.firstPackage); // the installed npm-extension arm
      const r = h.run();
      expect(r.status).toBe(0);

      // (b) The compile invocation the mock saw: --out under
      // $PI_BOLT_BUILD_HOME/build-$$, agent dir = the scratch farm.
      const log = h.log();
      expect(log).toMatch(/compile --out .*builds\/build-\d+\/pi-compiled/);
      expect(log).toContain(`PI_CODING_AGENT_DIR: ${h.scratch}`);

      // (c) Output contract at <tmp>/pi-bolt-runtime/pi-compiled/:
      // pi executable + pi-bolt.txt manifest + package.json. The launcher
      // reads pi-bolt.txt for its version-match gate; if the compiler ever
      // stops emitting it, this suite is the only signal.
      const pi = join(h.finalOut, "pi");
      accessSync(pi, constants.X_OK);
      expect(readFileSync(pi, "utf8")).toBe(FAKE_PI_BODY);
      expect(readFileSync(join(h.finalOut, "pi-bolt.txt"), "utf8")).toBe(
        MANIFEST + "\n",
      );
      expect(readFileSync(join(h.finalOut, "package.json"), "utf8")).toBe(
        COMPILED_PKG_JSON,
      );

      // (d) Trap cleanup: scratch dir GONE, no build-$$ leftover.
      expect(existsSync(h.scratch)).toBe(false);
      expect(
        readdirSync(h.buildHome).filter((n) => n.startsWith("build-")),
      ).toEqual([]);

      // Every NOT-installed littleCoder.packages entry is warned about and
      // skipped (only the first package was seeded into node_modules).
      for (const pkg of h.packages.slice(1)) {
        expect(r.stderr).toContain(
          `warning: ${pkg} is in littleCoder.packages but not installed; skipping`,
        );
      }
    } finally {
      h.cleanup();
    }
  });

  it("farm contains symlinks for the seeded extension and the sanitized npm-package name", () => {
    const h = new Harness();
    try {
      h.stock();
      const extDir = h.extension("fake-ext");
      const pkgDir = h.nodePackage(h.firstPackage);
      const r = h.run();
      expect(r.status).toBe(0);

      // The mock dumps the farm listing at compile time (before the trap
      // cleanup removes the scratch dir), so we assert from the log:
      const entries = h.farmEntries();
      expect(entries).toContain(`farm-entry: fake-ext -> ${extDir}`);
      expect(entries).toContain(
        `farm-entry: ${sanitize(h.firstPackage)} -> ${pkgDir}`,
      );
      // e.g. @plannotator/pi-extension -> plannotator-pi-extension
      expect(entries.length).toBe(2); // nothing else in the farm
    } finally {
      h.cleanup();
    }
  });

  it("destructive start: removes a pre-existing pi-compiled/ (SENTINEL gone, fresh output present)", () => {
    const h = new Harness();
    try {
      h.stock();
      h.extension("fake-ext");
      h.nodePackage(h.firstPackage);
      // Pre-seed an "old" pi-compiled/ with a sentinel file.
      mkdirSync(h.finalOut, { recursive: true });
      writeFileSync(join(h.finalOut, "SENTINEL"), "old build\n");
      const r = h.run();
      expect(r.status).toBe(0);
      // SENTINEL gone (FINAL_OUT is wiped at start)...
      expect(existsSync(join(h.finalOut, "SENTINEL"))).toBe(false);
      // ...and the fresh output is in place.
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
      expect(readFileSync(join(h.finalOut, "pi-bolt.txt"), "utf8")).toBe(
        MANIFEST + "\n",
      );
    } finally {
      h.cleanup();
    }
  });

  it("copies sibling runtime assets (theme) into pi-compiled/ as an exact replacement", () => {
    const h = new Harness();
    try {
      h.stock();
      h.extension("fake-ext");
      h.nodePackage(h.firstPackage);
      const themeDir = join(h.runtimeDir, "theme");
      mkdirSync(themeDir, { recursive: true });
      writeFileSync(join(themeDir, "dark.json"), '{"name":"dark"}\n');
      writeFileSync(join(themeDir, "STALE.json"), '{"name":"stale"}\n');
      const r = h.run();
      expect(r.status).toBe(0);

      // dark.json lands next to the compiled executable (the binary
      // resolves <exeDir>/theme/<name>.json at runtime):
      expect(readFileSync(join(h.finalOut, "theme", "dark.json"), "utf8")).toBe(
        '{"name":"dark"}\n',
      );

      // The script's rm-then-cp semantics (remove FINAL_OUT/theme, then
      // cp -r RUNTIME_DIR/theme over it) make pi-compiled/theme an EXACT
      // copy of runtime/theme at run time — so STALE.json, which IS
      // present in the runtime dir, is copied too (it persists). What
      // does not persist is anything in pi-compiled/theme that is absent
      // from runtime/theme (FINAL_OUT is wiped wholesale at start anyway;
      // see the SENTINEL test).
      expect(existsSync(join(h.finalOut, "theme", "STALE.json"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});
