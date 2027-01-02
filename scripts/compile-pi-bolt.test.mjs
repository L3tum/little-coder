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
//   <tmp>/mockbin/curl                 <- mock curl (same contract as
//                                         fetch-pi-bolt.test.mjs), FIRST on
//                                         PATH so no run can reach a real
//                                         network; logs URLs to
//                                         <tmp>/curl-urls.log and serves
//                                         kit/runtime fixtures + SHA256SUMS
//   <tmp>/fixtures/*.tar.gz            <- mock kit/runtime release assets
//
// The mock stock binary logs its argv and the PI_CODING_AGENT_DIR it was
// given to <tmp>/mock-stock.log and, when invoked as `compile --out DIR`,
// materializes the release output contract the launcher's candidate-#2
// preference silently depends on: DIR/pi (an executable printing
// "mock-compiled-pi"), DIR/pi-bolt.txt (the release manifest the
// launcher's version-match gate reads), and DIR/package.json. It also
// dumps the extensions-farm listing (name -> symlink target) into the
// log at compile time, so farm-content tests can assert without racing
// the script's trap cleanup of the scratch dir. --kit/--runtime values are
// logged as `--kit: DIR` / `--runtime: DIR` lines and validated (a real
// pi-bolt fails on "no kit.json" / "no bun"); non-empty MOCK_KIT_REJECT
// makes the mock refuse compiles that pass a kit (canned failure for the
// fallback test).
//
// Runs use PI_BOLT_BUILD_HOME=<tmp>/builds and a fake HOME=<tmp>/home so
// the script's real ~/.pi-bolt-builds default is never touched, and pin
// PI_BOLT_KIT_PLATFORM=linux-x64 so the kit/runtime asset names are
// deterministic on musl hosts and non-linux dev boxes. The spawned env is
// built from scratch (PATH, HOME, PI_BOLT_BUILD_HOME, MOCK_LOG, MOCK_*,
// PI_BOLT_KIT_PLATFORM) — no PI_BOLT_* / LITTLE_CODER_* developer exports
// are forwarded.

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
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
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
const REPO_URL = "https://github.com/opensec-git/Pi-Bolt";

/** @param {string} path */
function sha256Hex(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Mock curl source — the SAME contract as fetch-pi-bolt.test.mjs (serves
// *.tar.gz fixtures by basename and the SHA256SUMS mock file, logs every
// URL). Kept as a copy (test files stay standalone, like the fetch suite).
// Written to avoid bash brace-expansions (except one escaped ${url##*/}
// below) so the JS template literal needs no other $-escaping. The printf
// format strings use \\n / \\r\\n in this JS source, which land in the mock
// file as \n / \r\n (interpreted by bash printf as newline / CRLF).
const MOCK_CURL = `#!/usr/bin/env bash
# Mock curl for the compile-pi-bolt.sh tests. Logs every URL to $MOCK_CURL_LOG;
# serves canned responses. Non-empty MOCK_API_FAIL / MOCK_REDIRECT_FAIL force
# failures on the API / redirect-resolution requests.
log="$MOCK_CURL_LOG"
fixtures="$MOCK_FIXTURES_DIR"
sumsfile="$MOCK_SUMS_FILE"
if [ -z "$log" ] || [ -z "$fixtures" ]; then
  echo "mock curl: MOCK_CURL_LOG / MOCK_FIXTURES_DIR not set" >&2
  exit 1
fi

url=""
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then
    out="$a"
  elif [[ "$a" == http* ]]; then
    url="$a"
  fi
  prev="$a"
done
printf '%s\\n' "$url" >> "$log"

head_mode=0
for a in "$@"; do
  if [ "$a" = "-fsSI" ] || [ "$a" = "-I" ]; then
    head_mode=1
  fi
done

if [ "$url" = "https://api.github.com/repos/opensec-git/Pi-Bolt/releases/latest" ]; then
  if [ -n "$MOCK_API_FAIL" ]; then
    echo "mock curl: API request failed (canned failure)" >&2
    exit 1
  fi
  printf '{\\n  "tag_name": "bolt-v1.4.9",\\n  "name": "Bolt v1.4.9"\\n}\\n'
  exit 0
fi

if [ "$url" = "https://github.com/opensec-git/Pi-Bolt/releases/latest" ]; then
  if [ "$head_mode" = "1" ]; then
    if [ -n "$MOCK_REDIRECT_FAIL" ]; then
      echo "mock curl: redirect resolution failed (canned failure)" >&2
      exit 1
    fi
    printf 'HTTP/2 302\\r\\nlocation: https://github.com/opensec-git/Pi-Bolt/releases/tag/bolt-v1.4.9\\r\\n\\r\\n'
    exit 0
  fi
  echo "mock curl: unexpected GET of the releases/latest HTML page" >&2
  exit 1
fi

base="\${url##*/}"
case "$base" in
  *.tar.gz)
    if [ -f "$fixtures/$base" ]; then
      cat "$fixtures/$base" > "$out"
      exit 0
    fi
    echo "mock curl: HTTP 404 (no such asset: $base)" >&2
    exit 22
    ;;
  SHA256SUMS)
    if [ -n "$sumsfile" ] && [ -f "$sumsfile" ]; then
      cp "$sumsfile" "$out"
      exit 0
    fi
    echo "mock curl: HTTP 404 (no SHA256SUMS)" >&2
    exit 22
    ;;
  *)
    echo "mock curl: unhandled URL: $url" >&2
    exit 1
    ;;
esac
`;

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
# and dumps the extensions-farm listing into the log. --kit/--runtime are
# logged and validated (mirroring the real binary's "no bun"-style refusals);
# MOCK_KIT_REJECT makes any compile that passes a kit fail.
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
kit=""
rt=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--out" ]; then out="$a"; fi
  if [ "$prev" = "--kit" ]; then kit="$a"; fi
  if [ "$prev" = "--runtime" ]; then rt="$a"; fi
  prev="$a"
done
if [ -n "$kit" ]; then printf -- '--kit: %s\\n' "$kit" >> "$log"; fi
if [ -n "$rt" ]; then printf -- '--runtime: %s\\n' "$rt" >> "$log"; fi
if [ -z "$out" ]; then
  echo "mock pi: compile without --out DIR" >&2
  exit 1
fi
if [ -n "$MOCK_KIT_REJECT" ] && [ -n "$kit" ]; then
  echo "mock pi: refusing the given kit/runtime (canned failure)" >&2
  exit 1
fi
if [ -n "$kit" ] || [ -n "$rt" ]; then
  if [ -z "$kit" ] || [ -z "$rt" ]; then
    echo "mock pi: --kit and --runtime go together" >&2
    exit 1
  fi
  if [ ! -f "$kit/kit.json" ]; then
    echo "mock pi: no kit.json in $kit" >&2
    exit 1
  fi
  if [ ! -f "$rt/bun" ]; then
    echo "mock pi: no bun in $rt" >&2
    exit 1
  fi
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

// Optional test double for rm. When MOCK_SEED_BUILD_LINK is set, it recreates
// a symlink at BUILD_OUT/kit after the script's initial cleanup. This
// lets the cache-copy regression exercise a pre-existing extraction symlink
// without changing the production script's path layout.
const MOCK_RM = `#!/usr/bin/env bash
if [ -z "$MOCK_SEED_BUILD_LINK" ]; then
  exec /bin/rm "$@"
fi
seed=""
for arg in "$@"; do
  case "$arg" in
    */build-*/kit) ;;
    */build-*) seed="$arg" ;;
  esac
done
/bin/rm "$@" || exit $?
if [ -n "$seed" ]; then
  mkdir -p "$seed"
  ln -sfn "$MOCK_OUTSIDE" "$seed/kit"
fi
`;

// ---- harness ---------------------------------------------------------------

class Harness {
  /**
   * base/prefix control the mktemp location — tests pass a base containing
   * an apostrophe ("O'Brien") to prove the script survives repo paths that
   * break naive shell->JS string interpolation.
   */
  constructor({ base = tmpdir(), prefix = "compile-pi-bolt-test-" } = {}) {
    this.tmp = mkdtempSync(join(base, prefix));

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

    // Mock curl FIRST on PATH (same contract as fetch-pi-bolt.test.mjs):
    // no run can ever reach a real network, and the kit/runtime cache
    // tests assert on the URLs it logged.
    this.mockbin = join(this.tmp, "mockbin");
    mkdirSync(this.mockbin);
    const mockCurl = join(this.mockbin, "curl");
    writeFileSync(mockCurl, MOCK_CURL);
    chmodSync(mockCurl, 0o755);
    const mockRm = join(this.mockbin, "rm");
    writeFileSync(mockRm, MOCK_RM);
    chmodSync(mockRm, 0o755);
    this.fixturesDir = join(this.tmp, "fixtures");
    this.stageDir = join(this.tmp, "stage");
    mkdirSync(this.fixturesDir);
    mkdirSync(this.stageDir);
    this.sumsPath = join(this.tmp, "SHA256SUMS.mock");
    this.curlLogPath = join(this.tmp, "curl-urls.log");

    const realPkgs = JSON.parse(readFileSync(REAL_PKG, "utf8")).littleCoder;
    this.packages = realPkgs.packages;
    this.firstPackage = this.packages[0];
  }

  /**
   * Install the mock stock binary at <tmp>/pi-bolt-runtime/pi; when a
   * manifest line is given, ship pi-bolt.txt next to it too (the script
   * derives the kit-cache release tag from that file).
   */
  /** @param {string | null} [manifestLine] */
  stock(manifestLine = null) {
    mkdirSync(this.runtimeDir, { recursive: true });
    const bin = join(this.runtimeDir, "pi");
    writeFileSync(bin, MOCK_STOCK_PI);
    chmodSync(bin, 0o755);
    if (manifestLine !== null) {
      writeFileSync(join(this.runtimeDir, "pi-bolt.txt"), manifestLine + "\n");
    }
    return bin;
  }

  /** Seed a fake extension dir <tmp>/.pi/extensions/<name>/index.ts. */
  /** @param {string} name @param {string} [body] */
  extension(name, body = "// fake extension\nexport {};\n") {
    const dir = join(this.tmp, ".pi", "extensions", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.ts"), body);
    return dir;
  }

  /** Seed a fake installed npm package <tmp>/node_modules/<pkg>/. */
  /** @param {string} pkg */
  nodePackage(pkg) {
    const dir = join(this.tmp, "node_modules", pkg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"name":"' + pkg + '"}\n');
    return dir;
  }

  /**
   * Run the script. Env is built from scratch — PATH (mock curl first, then
   * bash/node/sed/coreutils), fake HOME, PI_BOLT_BUILD_HOME, MOCK_LOG, the
   * mock-curl contract vars, PI_BOLT_KIT_PLATFORM — so no developer-exported
   * PI_BOLT_* / LITTLE_CODER_* var can leak in.
   */
  /** @param {Record<string, string | undefined>} [extraEnv] */
  run(extraEnv = {}) {
    return spawnSync("bash", [this.scriptPath], {
      cwd: this.tmp,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: `${this.mockbin}${delimiter}${process.env.PATH}`,
        HOME: this.homeDir,
        PI_BOLT_BUILD_HOME: this.buildHome,
        MOCK_LOG: this.logPath,
        // Mock curl contract (empty = no canned failure / no sums served).
        MOCK_CURL_LOG: this.curlLogPath,
        MOCK_FIXTURES_DIR: this.fixturesDir,
        MOCK_SUMS_FILE: this.sumsPath,
        MOCK_API_FAIL: "",
        MOCK_REDIRECT_FAIL: "",
        // Canned "old pi-bolt rejects --kit" failure for the fallback test.
        MOCK_KIT_REJECT: "",
        // Optional pre-existing symlink injected into the kit copy destination.
        MOCK_SEED_BUILD_LINK: "",
        MOCK_OUTSIDE: "",
        // Pin the kit/runtime asset platform (deterministic on musl hosts
        // and non-linux dev boxes; the script's own detection is covered by
        // the fetch-side platform logic instead).
        PI_BOLT_KIT_PLATFORM: "linux-x64",
        ...extraEnv,
      },
    });
  }

  /** Build the mock kit + runtime release assets and their SHA256SUMS. */
  /** @param {string} [version] @param {string} [platform] */
  releaseKitAssets(version = "1.4.9", platform = "linux-x64") {
    /** @param {string} top @param {Record<string, string>} files */
    const mkFixture = (top, files) => {
      const dir = join(this.stageDir, top);
      mkdirSync(dir, { recursive: true });
      for (const [name, body] of Object.entries(files)) {
        const p = join(dir, name);
        writeFileSync(p, body);
        if (name === "bun") chmodSync(p, 0o755);
      }
      const r = spawnSync(
        "tar",
        [
          "-czf",
          join(this.fixturesDir, `${top}.tar.gz`),
          "-C",
          this.stageDir,
          top,
        ],
        { encoding: "utf8" },
      );
      if (r.status !== 0) throw new Error(`tar fixture failed: ${r.stderr}`);
    };
    mkFixture(`pi-bolt-kit-${platform}`, {
      "kit.json": `{"piBolt":"${version}","platform":"${platform}"}\n`,
      "gen-plugin-manifest.mjs": "// mock generator\n",
    });
    mkFixture(`pi-bolt-runtime-${platform}`, {
      bun: "#!/bin/sh\necho mock-bun\n",
    });
    this.sumsFromFixtures();
  }

  /** SHA256SUMS over the built fixtures (the mock release's own sums). */
  sumsFromFixtures() {
    const lines = readdirSync(this.fixturesDir)
      .filter((f) => f.endsWith(".tar.gz"))
      .map((f) => `${sha256Hex(join(this.fixturesDir, f))}  ${f}`);
    writeFileSync(this.sumsPath, lines.join("\n") + "\n");
  }

  /** The kit-cache dir the script should use for a tag (default root). */
  /** @param {string} tag @param {string} [platform] */
  cacheDir(tag, platform = "linux-x64") {
    return join(this.buildHome, "kit-cache", tag, platform);
  }

  /** URLs the mock curl was called with, in order. */
  urls() {
    if (!existsSync(this.curlLogPath)) return [];
    return readFileSync(this.curlLogPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
  }

  /** Forget all mock logs (isolate the observations of the next run). */
  resetLogs() {
    rmSync(this.logPath, { force: true });
    rmSync(this.curlLogPath, { force: true });
  }

  /** The mock stock binary's log (argv lines, env lines, farm entries). */
  /** @returns {string} */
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
/** @param {string} pkg */
function sanitize(pkg) {
  return pkg.replace(/^@/, "").replace(/\//g, "-");
}

/**
 * Build a deterministic gzipped USTAR archive (see the vendor-plannotator
 * test suite for the identical builder): hand-built because GNU tar
 * normalizes/refuses "../"-prefixed member names at STORE time, so the
 * adversarial fixtures need exact member names AND member types (symlink).
 * members: {name, body?, type? ("0" regular, "2" symlink, "1" hardlink),
 * linkname?, mode?}
 */
/**
 * @typedef {object} TarMember
 * @property {string} name
 * @property {string} [body]
 * @property {string} [type]
 * @property {string} [linkname]
 * @property {number} [mode]
 */
/** @param {TarMember[]} members @returns {Buffer} */
function buildTarGz(members) {
  /** @param {number} n @param {number} len */
  const octal = (n, len) => n.toString(8).padStart(len - 1, "0") + "\0";
  const blocks = [];
  for (const m of members) {
    if (m.name.length > 99) throw new Error("fixture member name too long");
    const data = Buffer.from(m.body ?? "");
    const h = Buffer.alloc(512, 0);
    h.write(m.name, 0, "utf8");
    h.write(octal(m.mode ?? (m.type === "2" ? 0o777 : 0o644), 8), 100);
    h.write(octal(0, 8), 108);
    h.write(octal(0, 8), 116);
    h.write(octal(data.length, 12), 124);
    h.write(octal(1700000000, 12), 136);
    h.write("        ", 148); // checksum placeholder: 8 spaces
    h.write(m.type ?? "0", 156);
    if (m.linkname) h.write(m.linkname, 157, "utf8");
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h);
    if (data.length > 0) {
      const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
      data.copy(pad);
      blocks.push(pad);
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // two zero end-blocks
  return gzipSync(Buffer.concat(blocks));
}

/** The clean kit payload the script's cache_ready gate + mock compiler want. */
function cleanKitMembers() {
  return [
    {
      name: "pi-bolt-kit-linux-x64/kit.json",
      body: '{"piBolt":"1.4.9","platform":"linux-x64"}\n',
    },
    {
      name: "pi-bolt-kit-linux-x64/gen-plugin-manifest.mjs",
      body: "// mock generator\n",
    },
  ];
}

/** N padding members with long names: N * ~135-byte `tar -tzvf` lines. */
/** @param {number} n @returns {TarMember[]} */
function padKitMembers(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `pi-bolt-kit-linux-x64/pad/padmodule-${String(i).padStart(5, "0")}-${"x".repeat(35)}.ts`,
    body: "// pad\n",
  }));
}

/** Replace the mock release's KIT asset with a hand-built one (the runtime
 *  asset stays the clean one), and refresh the mock release SHA256SUMS so
 *  the script's SHA check passes and the guard is what decides. */
/** @param {Harness} h @param {TarMember[]} members */
function setKitFixture(h, members) {
  writeFileSync(
    join(h.fixturesDir, "pi-bolt-kit-linux-x64.tar.gz"),
    buildTarGz(members),
  );
  h.sumsFromFixtures();
}

/** Seed the standard cache-test repo: stock binary WITH a release
 *  manifest (the tag source), mock release kit/runtime + sums, one
 *  extension and the installed npm package. */
function seeded() {
  const h = new Harness();
  h.stock(MANIFEST);
  h.releaseKitAssets("1.4.9");
  h.extension("fake-ext");
  h.nodePackage(h.firstPackage);
  return h;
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

// ---- kit/runtime cache -----------------------------------------------------
// These exercise the script's persistent compile-kit cache (see its header):
// MISS downloads the release's kit + runtime once (SHA-256-verified against
// the release SHA256SUMS served by the mock curl); HIT passes
// --kit/--runtime folders and touches NO network. The mock curl on PATH
// makes any accidental real network use impossible AND observable: every
// hermetic expectation below is "the curl log is empty / has exactly N
// lines".

describe("compile-pi-bolt.sh kit/runtime cache", () => {
  /** @param {string} tag @param {string} asset */
  const assetUrl = (tag, asset) =>
    `${REPO_URL}/releases/download/${tag}/${asset}`;
  /** @param {string} text @param {string} prefix */
  const lastLine = (text, prefix) => {
    const lines = text.split("\n").filter((l) => l.startsWith(prefix));
    return lines[lines.length - 1] ?? "";
  };

  it("cache MISS downloads kit + runtime + SHA256SUMS once, verifies, and compiles from the populated cache", () => {
    const h = seeded();
    try {
      const r = h.run();
      expect(r.status).toBe(0);

      // Exactly three network hits, sums-first (the fetch script's verify
      // pattern: checksums in hand before any payload is trusted).
      expect(h.urls()).toEqual([
        assetUrl("bolt-v1.4.9", "SHA256SUMS"),
        assetUrl("bolt-v1.4.9", "pi-bolt-kit-linux-x64.tar.gz"),
        assetUrl("bolt-v1.4.9", "pi-bolt-runtime-linux-x64.tar.gz"),
      ]);

      // Cache published under PI_BOLT_BUILD_HOME, keyed by tag + platform.
      const cache = h.cacheDir("bolt-v1.4.9");
      expect(readFileSync(join(cache, "kit", "kit.json"), "utf8")).toContain(
        '"piBolt":"1.4.9"',
      );
      accessSync(join(cache, "runtime", "bun"), constants.R_OK);
      expect(existsSync(join(cache, "SHA256SUMS"))).toBe(true);

      // --kit is a per-build copy (the trap deletes it — assert from the
      // mock's log); --runtime is the cached folder itself.
      const log = h.log();
      expect(lastLine(log, "--kit: ")).toMatch(/builds\/build-\d+\/kit$/);
      expect(lastLine(log, "--runtime: ")).toBe(
        `--runtime: ${join(cache, "runtime")}`,
      );
      expect(r.stdout).toContain("downloaded once, verified");
    } finally {
      h.cleanup();
    }
  });

  it("cache HIT: the second compile passes --kit/--runtime and hits ZERO curl", () => {
    const h = seeded();
    try {
      expect(h.run().status).toBe(0); // populate the cache

      h.resetLogs();
      const r = h.run();
      expect(r.status).toBe(0);
      expect(h.urls()).toEqual([]); // ZERO curl invocations, not even sums
      expect(r.stdout).toContain("from cache");
      const log = h.log();
      expect(log).toContain("--kit: ");
      expect(log).toContain(
        `--runtime: ${join(h.cacheDir("bolt-v1.4.9"), "runtime")}`,
      );
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("a changed release version invalidates the cache (new tag -> new downloads, new cache dir)", () => {
    const h = seeded();
    try {
      expect(h.run().status).toBe(0); // cache bolt-v1.4.9

      writeFileSync(
        join(h.runtimeDir, "pi-bolt.txt"),
        "Pi-Bolt 1.5.0 (Pi 1.10.0), linux-x64, JIT off, built 2026-12-12\n",
      );
      h.resetLogs();
      const r = h.run();
      expect(r.status).toBe(0);
      expect(h.urls()).toEqual([
        assetUrl("bolt-v1.5.0", "SHA256SUMS"),
        assetUrl("bolt-v1.5.0", "pi-bolt-kit-linux-x64.tar.gz"),
        assetUrl("bolt-v1.5.0", "pi-bolt-runtime-linux-x64.tar.gz"),
      ]);
      expect(existsSync(h.cacheDir("bolt-v1.5.0"))).toBe(true);
      expect(lastLine(h.log(), "--runtime: ")).toBe(
        `--runtime: ${join(h.cacheDir("bolt-v1.5.0"), "runtime")}`,
      );
      // The old tag's cache is left alone (separate key, never shared).
      expect(existsSync(h.cacheDir("bolt-v1.4.9"))).toBe(true);
      expect(r.stdout).toContain("no kit/runtime cached for bolt-v1.5.0");
    } finally {
      h.cleanup();
    }
  });

  it("PI_BOLT_NO_CACHE=1 bypasses the cache: plain compile, zero curl, no --kit", () => {
    const h = seeded();
    try {
      const r = h.run({ PI_BOLT_NO_CACHE: "1" });
      expect(r.status).toBe(0);
      expect(h.urls()).toEqual([]);
      expect(h.log()).toContain("compile --out");
      expect(h.log()).not.toContain("--kit:");
      expect(r.stdout).toContain("PI_BOLT_NO_CACHE=1");
      expect(existsSync(join(h.buildHome, "kit-cache"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("MISS with an unreachable SHA256SUMS falls back to the plain compile with a warning (nothing cached, output still produced)", () => {
    const h = seeded();
    try {
      rmSync(h.sumsPath, { force: true }); // sums "gone" -> offline-MISS behavior
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("could not download the release SHA256SUMS");
      expect(r.stderr).toContain("falling back to the plain compile");
      expect(h.log()).toContain("compile --out");
      expect(h.log()).not.toContain("--kit:");
      // No cache, and no .tmp-$$ leftovers of the failed populate.
      expect(existsSync(join(h.buildHome, "kit-cache"))).toBe(false);
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("a SHA-256 mismatch is refused and falls back to the plain compile (cache stays empty)", () => {
    const h = seeded();
    try {
      // Corrupt the kit line of the mock release sums (runtime stays true).
      const runtimeSha = sha256Hex(
        join(h.fixturesDir, "pi-bolt-runtime-linux-x64.tar.gz"),
      );
      writeFileSync(
        h.sumsPath,
        `${"0".repeat(64)}  pi-bolt-kit-linux-x64.tar.gz\n${runtimeSha}  pi-bolt-runtime-linux-x64.tar.gz\n`,
      );
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(
        "SHA-256 MISMATCH for pi-bolt-kit-linux-x64.tar.gz",
      );
      expect(r.stderr).toContain("falling back to the plain compile");
      expect(h.log()).not.toContain("--kit:");
      expect(existsSync(join(h.buildHome, "kit-cache"))).toBe(false);
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("when the cached kit/runtime is REJECTED, retries with the plain compile (the old behavior)", () => {
    const h = seeded();
    try {
      expect(h.run().status).toBe(0); // populate the cache

      h.resetLogs();
      // Cache HIT, but the "installed pi-bolt" (MOCK_KIT_REJECT) refuses
      // --kit/--runtime: simulates an old pi-bolt or a mismatched kit.
      const r = h.run({ MOCK_KIT_REJECT: "1" });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("retrying with the plain compile");
      const argLines = h
        .log()
        .split("\n")
        .filter((l) => l.startsWith("args: "));
      expect(argLines.length).toBe(2);
      expect(argLines[0]).toContain("--kit");
      expect(argLines[1]).not.toContain("--kit");
      // The fallback needs no network either (the cache HIT path downloads
      // nothing, and the mock stock compiler fetches nothing itself).
      expect(h.urls()).toEqual([]);
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("without a release manifest it stays off the network: warning + plain compile", () => {
    const h = new Harness();
    try {
      h.stock(); // no pi-bolt.txt -> the tag cannot be determined
      h.releaseKitAssets(); // assets exist but must NOT be fetched
      h.extension("fake-ext");
      h.nodePackage(h.firstPackage);
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("cannot determine this release's tag");
      expect(h.urls()).toEqual([]);
      expect(h.log()).toContain("compile --out");
      expect(h.log()).not.toContain("--kit:");
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Kit/runtime ARCHIVE MEMBER GUARDS: downloaded kit/runtime tarballs must be
// refused when they carry absolute/".." MEMBER NAMES or hardlink members,
// or when an unpacked SYMLINK resolves outside the unpacked tree — the
// compile later COPIES and EXECUTES what it finds, so an escaping link is a
// read/write path out of the sandbox. In-tree links stay ACCEPTED: the real
// pi-bolt kits ship npm-workspace links (tree/node_modules/@s/pkg ->
// ../../packages/x, dangling and ".."-bearing but same-tree), and refusing
// them unconditionally made the cache permanently unusable (live-verified
// against bolt-v1.4.9 — every compile fell back to a plain re-download).
// ---------------------------------------------------------------------------

describe("compile-pi-bolt.sh kit archive member guards", () => {
  it("refuses a kit archive whose symlink escapes the unpacked tree (plain-compile fallback, nothing cached)", () => {
    // All member NAMES are in-tree; the member is a symlink whose TARGET is
    // foreign — post-extract containment must catch it before publish, and
    // the compile must fall back to the plain (uncached) path.
    const h = seeded();
    try {
      setKitFixture(h, [
        ...cleanKitMembers(),
        {
          name: "pi-bolt-kit-linux-x64/evil-link",
          type: "2",
          linkname: "/etc/passwd",
        },
      ]);
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toContain(
        "an unpacked symlink resolves outside the unpacked tree",
      );
      expect(r.stderr).toContain("falling back to the plain compile");
      // the compile ran WITHOUT a kit, and no cache was published
      expect(h.log()).toContain("compile --out");
      expect(h.log()).not.toContain("--kit:");
      // no cache ENTRY was published (the cache root itself may exist — the
      // refusal happens after its creation; the entry never is)
      expect(existsSync(h.cacheDir("bolt-v1.4.9"))).toBe(false);
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true); // soft-fail intact
    } finally {
      h.cleanup();
    }
  });

  it("refuses an escaping symlink plus a child before writing outside the stage", () => {
    const h = seeded();
    try {
      const outside = join(h.tmp, "outside-kit-target");
      mkdirSync(outside);
      setKitFixture(h, [
        ...cleanKitMembers(),
        {
          name: "pi-bolt-kit-linux-x64/escape",
          type: "2",
          linkname: outside,
        },
        {
          name: "pi-bolt-kit-linux-x64/escape/pwn",
          body: "must not escape\n",
        },
      ]);
      const r = h.run();
      expect(r.status).toBe(0); // cache refusal retains the plain-compile fallback
      expect(r.stderr).toMatch(/member beneath symlink|symlink/i);
      expect(existsSync(join(outside, "pwn"))).toBe(false);
      expect(existsSync(h.cacheDir("bolt-v1.4.9"))).toBe(false);
      expect(h.log()).not.toContain("--kit:");
    } finally {
      h.cleanup();
    }
  });

  it("refuses a kit link that escapes the kit after cache layout flattening", () => {
    const h = seeded();
    try {
      setKitFixture(h, [
        ...cleanKitMembers(),
        {
          name: "pi-bolt-kit-linux-x64/escape",
          type: "2",
          linkname: "../runtime/bun",
        },
      ]);
      const r = h.run();
      expect(r.status).toBe(0); // retain the plain-compile fallback
      expect(r.stderr).toMatch(/outside its kit|copied kit|symlink/i);
      expect(existsSync(h.cacheDir("bolt-v1.4.9"))).toBe(false);
      expect(h.log()).not.toContain("--kit:");
    } finally {
      h.cleanup();
    }
  });

  it("does not write through a pre-existing kit copy destination symlink", () => {
    const h = seeded();
    try {
      // The cached kit has regular children which will be extracted through
      // the symlink injected at BUILD_OUT/kit on the second run.
      setKitFixture(h, [
        ...cleanKitMembers(),
        {
          name: "pi-bolt-kit-linux-x64/escape/pwn",
          body: "must not escape\n",
        },
      ]);
      expect(h.run().status).toBe(0); // populate the verified cache
      const outside = join(h.tmp, "outside-compile-destination");
      mkdirSync(outside);
      h.resetLogs();
      const r = h.run({
        MOCK_SEED_BUILD_LINK: "1",
        MOCK_OUTSIDE: outside,
      });
      expect(r.status).toBe(0);
      expect(existsSync(join(outside, "escape", "pwn"))).toBe(false);
      // The fixed script discards the injected destination and copies into a
      // fresh directory; the cached kit is still usable.
      expect(h.log()).toContain("--kit:");
    } finally {
      h.cleanup();
    }
  });

  it("ACCEPTS in-tree workspace symlinks — the real kit shape — publishes, and the HIT is zero-curl", () => {
    // Mirrors the eight symlinks the REAL bolt-v1.4.9 kit ships: dangling
    // relative targets containing '..' that resolve INSIDE the tree. A
    // blanket symlink refusal used to reject this archive, re-downloading
    // ~53 MB on EVERY compile (the gap this cache exists to close).
    const h = seeded();
    try {
      setKitFixture(h, [
        ...cleanKitMembers(),
        {
          name: "pi-bolt-kit-linux-x64/tree/node_modules/@s/pkg",
          type: "2",
          linkname: "../../packages/pkg",
        },
        {
          name: "pi-bolt-kit-linux-x64/tree/node_modules/@s/two",
          type: "2",
          linkname: "../../packages/two",
        },
      ]);
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain("refusing");
      expect(h.log()).toContain("--kit: "); // compiled FROM the kit
      expect(h.log()).not.toContain("ESCAPED");
      // the link survived into the cache and stayed in-tree
      expect(
        existsSync(join(h.cacheDir("bolt-v1.4.9"), "kit", "kit.json")),
      ).toBe(true);
      h.resetLogs();
      const r2 = h.run();
      expect(r2.status).toBe(0);
      expect(h.urls()).toEqual([]); // zero-curl HIT on the link-bearing cache
      expect(r2.stdout).toContain("from cache");
    } finally {
      h.cleanup();
    }
  });

  it("refuses a hardlink member (name checks pass — the TYPE guard decides)", () => {
    const h = seeded();
    try {
      setKitFixture(h, [
        ...cleanKitMembers(),
        {
          name: "pi-bolt-kit-linux-x64/linked.json",
          type: "1",
          linkname: "pi-bolt-kit-linux-x64/kit.json",
        },
      ]);
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("refusing pi-bolt-kit-linux-x64.tar.gz");
      expect(r.stderr).toContain("hardlink member");
      expect(existsSync(join(h.buildHome, "kit-cache"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("the guard does NOT invert on >64 KB listings with the offending member FIRST (SIGPIPE/pipefail regression)", () => {
    // The inversion being guarded against: `tar -tzf | grep -q` under
    // pipefail — grep's early exit SIGPIPEs tar (rc 141) once the listing
    // exceeds the pipe
    // buffer (~64 KB), and `if ! pipeline` read that as CLEAN, letting a
    // FLAGGED archive through to extraction. Real kit listings are ~660 KB,
    // so this was the normal case, not a corner. Offending member goes FIRST.
    const h = seeded();
    try {
      setKitFixture(h, [
        { name: "../ESCAPED.txt", body: "escaped\n" },
        {
          name: "pi-bolt-kit-linux-x64/evil-link",
          type: "2",
          linkname: "/etc/shadow",
        },
        ...cleanKitMembers(),
        ...padKitMembers(2500), // ~340 KB of `tar -tzvf` lines
      ]);
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("refusing pi-bolt-kit-linux-x64.tar.gz");
      expect(h.log()).not.toContain("--kit:");
      expect(existsSync(join(h.buildHome, "kit-cache"))).toBe(false);
      // nothing escaped: neither the stage dir nor the build home gained the
      // member (GNU tar would have stripped the "../" INTO the stage; BSD
      // tar would have walked it out) — either way the archive is refused
      // BEFORE extraction, so neither dir may contain it.
      expect(existsSync(join(h.buildHome, "ESCAPED.txt"))).toBe(false);
      expect(existsSync(join(h.tmp, "ESCAPED.txt"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("a CLEAN kit with a >64 KB listing still passes the guard (no always-refuse regression)", () => {
    const h = seeded();
    try {
      setKitFixture(h, [...cleanKitMembers(), ...padKitMembers(2500)]);
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain("refusing");
      expect(h.log()).toContain("--kit: "); // compiled from the (large) kit
      expect(
        existsSync(join(h.cacheDir("bolt-v1.4.9"), "kit", "kit.json")),
      ).toBe(true);
      // ...and the NEXT compile is a zero-curl cache HIT despite the size
      h.resetLogs();
      const r2 = h.run();
      expect(r2.status).toBe(0);
      expect(h.urls()).toEqual([]);
      expect(r2.stdout).toContain("from cache");
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// CACHE INTEGRITY: a published cache entry records the SHA-256 of every
// unpacked file (EXTRACTED-SHA256SUMS); every HIT re-verifies against it
// BEFORE the cached bun is executed. A same-user tamper must warn and
// repopulate — and must never turn into a hard build failure.
// ---------------------------------------------------------------------------

describe("compile-pi-bolt.sh kit cache checksum re-verification", () => {
  it("publishes EXTRACTED-SHA256SUMS, cache root is 700, and a clean HIT still costs ZERO curl", () => {
    const h = seeded();
    try {
      expect(h.run().status).toBe(0);
      const cache = h.cacheDir("bolt-v1.4.9");
      expect(existsSync(join(cache, "EXTRACTED-SHA256SUMS"))).toBe(true);
      // the sums file covers the unpacked content, paths relative to the entry
      const sums = readFileSync(join(cache, "EXTRACTED-SHA256SUMS"), "utf8");
      expect(sums).toContain("kit/kit.json");
      expect(sums).toContain("runtime/bun");
      // cache root is owner-only (it holds the kit we later EXECUTE)
      expect(statSync(join(h.buildHome, "kit-cache")).mode & 0o777).toBe(0o700);
      h.resetLogs();
      const r2 = h.run();
      expect(r2.status).toBe(0);
      expect(h.urls()).toEqual([]); // re-verification is offline
      expect(r2.stdout).toContain("from cache");
    } finally {
      h.cleanup();
    }
  });

  it("a tampered cached byte is DETECTED on HIT: warn, repopulate, compile succeeds from a verified cache", () => {
    const h = seeded();
    try {
      expect(h.run().status).toBe(0);
      const cache = h.cacheDir("bolt-v1.4.9");
      const kitJson = join(cache, "kit", "kit.json");
      writeFileSync(kitJson, readFileSync(kitJson, "utf8") + "TAMPERED");
      h.resetLogs();
      const r = h.run();
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/no longer matches|tampered/i);
      expect(r.stdout).toContain("downloaded once, verified"); // re-populated
      expect(h.log()).toContain("--kit: ");
      // the kit on disk is the pristine one again
      expect(readFileSync(kitJson, "utf8")).not.toContain("TAMPERED");
      // and a later run is a clean zero-curl HIT
      h.resetLogs();
      const r2 = h.run();
      expect(r2.status).toBe(0);
      expect(h.urls()).toEqual([]);
      expect(r2.stdout).toContain("from cache");
    } finally {
      h.cleanup();
    }
  });

  it("tampered cache + NO network: warns, falls back to the plain compile, NEVER hard-fails", () => {
    const h = seeded();
    try {
      expect(h.run().status).toBe(0);
      const cache = h.cacheDir("bolt-v1.4.9");
      writeFileSync(join(cache, "runtime", "bun"), "# tampered\n");
      rmSync(h.sumsPath); // no network: repopulation cannot succeed
      h.resetLogs();
      const r = h.run();
      expect(r.status).toBe(0); // soft-fail contract holds
      expect(r.stderr).toMatch(/no longer matches|tampered/i);
      expect(h.log()).toContain("compile --out"); // plain compile ran
      expect(h.log()).not.toContain("--kit:");
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Release INPUT VALIDATION: PI_BOLT_VERSION / PI_BOLT_KIT_PLATFORM are
// interpolated into cache paths (which get deleted and re-published) —
// implausible values are refused with a warning BEFORE any network,
// soft-failing to the plain compile.
// ---------------------------------------------------------------------------

describe("compile-pi-bolt.sh release input validation", () => {
  it("PI_BOLT_VERSION with path traversal: warned, ZERO curl calls, plain compile, nothing published outside the cache", () => {
    const h = seeded();
    try {
      const r = h.run({ PI_BOLT_VERSION: "x/../evil" });
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/implausible/);
      expect(h.urls()).toEqual([]); // refused BEFORE the fallback's network use
      expect(h.log()).toContain("compile --out");
      expect(h.log()).not.toContain("--kit:");
      expect(existsSync(join(h.buildHome, "kit-cache"))).toBe(false);
      expect(existsSync(join(h.buildHome, "evil"))).toBe(false); // the delete/publish target was never touched
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("PI_BOLT_KIT_PLATFORM with path traversal is refused the same way", () => {
    const h = seeded();
    try {
      const r = h.run({ PI_BOLT_KIT_PLATFORM: "../../evil" });
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/implausible/);
      expect(h.urls()).toEqual([]);
      expect(h.log()).not.toContain("--kit:");
      expect(existsSync(join(h.tmp, "evil"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("PI_BOLT_VERSION=v1.4.9 normalizes to bolt-v1.4.9 (single v), not bolt-vv1.4.9", () => {
    const h = seeded();
    try {
      const r = h.run({ PI_BOLT_VERSION: "v1.4.9" });
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(/implausible|unknown PI_BOLT_VERSION/);
      // the FETCHED release tag (not just the cache dir name) proves the
      // normalization happened before the URL was built
      expect(h.urls()).toEqual([
        `${REPO_URL}/releases/download/bolt-v1.4.9/SHA256SUMS`,
        `${REPO_URL}/releases/download/bolt-v1.4.9/pi-bolt-kit-linux-x64.tar.gz`,
        `${REPO_URL}/releases/download/bolt-v1.4.9/pi-bolt-runtime-linux-x64.tar.gz`,
      ]);
      expect(existsSync(h.cacheDir("bolt-v1.4.9"))).toBe(true);
      expect(existsSync(join(h.buildHome, "kit-cache", "bolt-vv1.4.9"))).toBe(
        false,
      );
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Repo paths that break naive shell->JS interpolation: the PKGS read embeds
// $REPO into a node -p single-quoted string — an apostrophe in the path used
// to SYNTAX-ERROR it (leaving the bundled-package farm silently EMPTY, or
// worse: a path designed to inject JS). The fix passes the path via env.
// ---------------------------------------------------------------------------

describe("compile-pi-bolt.sh repo paths with shell-hostile characters", () => {
  it("a repo path containing an apostrophe (O'Brien) still reads littleCoder.packages", () => {
    const root = mkdtempSync(join(tmpdir(), "lc-apos-"));
    const base = join(root, "it's a repo"); // a path with a shell-hostile char
    mkdirSync(base, { recursive: true });
    const h = new Harness({ base });
    try {
      h.stock();
      h.extension("fake-ext");
      const pkgDir = h.nodePackage(h.firstPackage); // installed: joins the farm
      const r = h.run();
      expect(r.status).toBe(0);
      // the parse WORKED: the installed package entered the farm ...
      expect(h.farmEntries()).toContain(
        `farm-entry: ${sanitize(h.firstPackage)} -> ${pkgDir}`,
      );
      // ... and every not-installed entry hit the per-package warning (an
      // empty silent parse would warn for NONE of them)
      for (const pkg of h.packages.slice(1)) {
        expect(r.stderr).toContain(
          `warning: ${pkg} is in littleCoder.packages but not installed`,
        );
      }
      expect(existsSync(join(h.finalOut, "pi"))).toBe(true);
    } finally {
      h.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
