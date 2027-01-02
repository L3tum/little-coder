// Hermetic tests for scripts/fetch-pi-bolt.sh.
//
// Harness shape (per test):
//   <tmp>/scripts/fetch-pi-bolt.sh   <- copy of the real script, so its
//                                       $(dirname $0)/.. DEST logic lands in
//                                       <tmp>/pi-bolt-runtime/
//   <tmp>/mockbin/curl               <- mock curl, placed FIRST on PATH
//   <tmp>/fixtures/*.tar.gz          <- real tiny tarballs built with the tar CLI
//   <tmp>/SHA256SUMS.mock            <- canned SHA256SUMS
//
// The mock curl logs every URL it is called with to <tmp>/curl-urls.log and
// serves: canned API JSON containing "tag_name": "bolt-v1.4.9" for the GitHub
// API URL; canned "HTTP/2 302" + "location: .../releases/tag/bolt-v1.4.9"
// headers when called with -fsSI on .../releases/latest; the fixture tarball
// bytes for download URLs; the canned SHA256SUMS for sums URLs; and exit code
// 22 (like curl -f on HTTP 404) for assets that do not exist.

import { describe, it, expect } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  rmSync,
  readFileSync,
  readdirSync,
  lstatSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const repoRoot = join(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SCRIPT = join(repoRoot, "scripts", "fetch-pi-bolt.sh");

const REPO = "https://github.com/opensec-git/Pi-Bolt";
const API_URL =
  "https://api.github.com/repos/opensec-git/Pi-Bolt/releases/latest";
const LATEST_URL = `${REPO}/releases/latest`;
const TAG = "bolt-v1.4.9";

// The fixtures are linux-x64-coupled (the "auto" variant picks the AVX2
// default asset and glibc detection on this platform; arm64 or musl
// machines would resolve to assets the fixture set cannot serve).
const isLinuxX64 = process.platform === "linux" && process.arch === "x64";

const FAKE_PI = "#!/bin/sh\necho fake-pi\n";
const FAKE_PI_BASELINE = "#!/bin/sh\necho fake-pi-baseline\n";
const MANIFEST =
  "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT off, built 2026-12-12";
// The release tarballs ship a package.json (name = the bundled pi package,
// version = the bundled pi version) that the binary reads at runtime to
// report its version; the fetch script must copy it next to the binary.
const PKG_JSON =
  '{"name":"@earendil-works/pi-coding-agent","version":"1.10.0"}\n';
const MANIFEST_BASELINE =
  "Pi-Bolt 1.4.9 (Pi 1.10.0), linux-x64, JIT on, built 2026-12-12";

// Mock curl source. Written to avoid bash brace-expansions (except one escaped
// ${url##*/} below) so the JS template literal needs no other $-escaping.
// The printf format strings use \\n / \\r\\n in this JS source, which land in
// the mock file as \n / \r\n (interpreted by bash printf as newline / CRLF).
const MOCK_CURL = `#!/usr/bin/env bash
# Mock curl for the fetch-pi-bolt.sh tests. Logs every URL to $MOCK_CURL_LOG;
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

// ---- fixture + harness helpers ---------------------------------------------

/** @param {string} path */
function sha256Hex(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Build a real .tar.gz named <topLevel>.tar.gz containing a single top-level
 * dir <topLevel>/ with a fake `pi` executable and pi-bolt.txt manifest.
 * `extraFiles` maps relpaths (relative to the top-level dir) to file
 * content, e.g. { "theme/dark.json": "...", "pi-start": "..." }.
 */
/**
 * @typedef {object} FixtureOptions
 * @property {boolean} [withPi]
 * @property {string} [piContent]
 * @property {string} [manifestLine]
 * @property {Record<string, string>} [extraFiles]
 */
/** @param {string} fixturesDir @param {string} stageDir @param {string} topLevel @param {FixtureOptions} [opts] */
function buildFixture(fixturesDir, stageDir, topLevel, opts = {}) {
  const {
    withPi = true,
    piContent = FAKE_PI,
    manifestLine = MANIFEST,
    extraFiles = {},
  } = opts;
  const dir = join(stageDir, topLevel);
  mkdirSync(dir, { recursive: true });
  if (withPi) writeFileSync(join(dir, "pi"), piContent);
  writeFileSync(join(dir, "pi-bolt.txt"), manifestLine + "\n");
  writeFileSync(join(dir, "package.json"), PKG_JSON);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  const outTar = join(fixturesDir, `${topLevel}.tar.gz`);
  const r = spawnSync("tar", ["-czf", outTar, "-C", stageDir, topLevel], {
    encoding: "utf8",
  });
  if (r.status !== 0)
    throw new Error(`tar failed building fixture: ${r.stderr}`);
}

/**
 * Build a .tar.gz named <topLevel>.tar.gz whose entry list contains a
 * "../evil.txt" member (built via tar --transform).
 */
/** @param {string} fixturesDir @param {string} stageDir @param {string} [topLevel] */
function buildTraversalFixture(
  fixturesDir,
  stageDir,
  topLevel = "pi-bolt-linux-x64",
) {
  const dir = join(stageDir, "traversal-stage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "evil.txt"), "evil\n");
  const outTar = join(fixturesDir, `${topLevel}.tar.gz`);
  const r = spawnSync(
    "tar",
    ["-czf", outTar, "--transform", "s|^evil.txt$|../evil.txt|", "evil.txt"],
    { cwd: dir, encoding: "utf8" },
  );
  if (r.status !== 0)
    throw new Error(`tar failed building traversal fixture: ${r.stderr}`);
}

/**
 * Build a deterministic gzipped USTAR archive with exact member types and
 * link targets. GNU tar normalizes some hardlink targets while storing a
 * fixture, so adversarial link cases need this small hand-built archive.
 * members: {name, body?, type? ("0" regular, "1" hardlink, "2" symlink,
 * "5" directory), linkname?, mode?}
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

/** Minimal release payload, with a caller-supplied pi member for link tests. */
/** @param {string} topLevel @param {TarMember | null} [piMember] @returns {TarMember[]} */
function payloadMembers(topLevel, piMember) {
  return [
    { name: `${topLevel}/`, type: "5", mode: 0o755 },
    piMember ?? {
      name: `${topLevel}/pi`,
      body: FAKE_PI,
      mode: 0o755,
    },
    { name: `${topLevel}/pi-bolt.txt`, body: MANIFEST + "\n" },
    { name: `${topLevel}/package.json`, body: PKG_JSON },
  ];
}

class Harness {
  constructor() {
    this.tmp = mkdtempSync(join(tmpdir(), "fetch-pi-bolt-test-"));
    const scriptsDir = join(this.tmp, "scripts");
    mkdirSync(scriptsDir);
    this.scriptPath = join(scriptsDir, "fetch-pi-bolt.sh");
    writeFileSync(this.scriptPath, readFileSync(REAL_SCRIPT));
    chmodSync(this.scriptPath, 0o755);

    const mockbin = join(this.tmp, "mockbin");
    mkdirSync(mockbin);
    const mockCurl = join(mockbin, "curl");
    writeFileSync(mockCurl, MOCK_CURL);
    chmodSync(mockCurl, 0o755);

    this.fixturesDir = join(this.tmp, "fixtures");
    this.stageDir = join(this.tmp, "stage");
    mkdirSync(this.fixturesDir);
    mkdirSync(this.stageDir);

    this.sumsPath = join(this.tmp, "SHA256SUMS.mock");
    this.logPath = join(this.tmp, "curl-urls.log");
    this.dest = join(this.tmp, "pi-bolt-runtime");
  }

  /** @param {string} topLevel @param {FixtureOptions} [opts] */
  fixture(topLevel, opts = {}) {
    buildFixture(this.fixturesDir, this.stageDir, topLevel, opts);
  }

  /** @param {string} [topLevel] */
  traversalFixture(topLevel = "pi-bolt-linux-x64") {
    buildTraversalFixture(this.fixturesDir, this.stageDir, topLevel);
  }

  /** Write an exact-type USTAR fixture and return its path. */
  /** @param {string} topLevel @param {TarMember[]} members */
  archiveFixture(topLevel, members) {
    const path = join(this.fixturesDir, `${topLevel}.tar.gz`);
    writeFileSync(path, buildTarGz(members));
    return path;
  }

  /** Write SHA256SUMS for the fixture tarballs (or use explicit content). */
  /** @param {string} [content] */
  sums(content) {
    if (typeof content === "string") {
      writeFileSync(this.sumsPath, content);
      return;
    }
    const lines = readdirSync(this.fixturesDir)
      .filter((f) => f.endsWith(".tar.gz"))
      .map((f) => `${sha256Hex(join(this.fixturesDir, f))}  ${f}`);
    writeFileSync(this.sumsPath, lines.join("\n") + "\n");
  }

  /** Run the script with the mock curl first on PATH. */
  /** @param {Record<string, string | undefined>} [extraEnv] */
  run(extraEnv = {}) {
    const mockbin = join(this.tmp, "mockbin");
    // Env hygiene: a developer-exported PI_BOLT_VERSION / PI_BOLT_VARIANT /
    // PI_BOLT_EXPECTED_SHA256 would silently change which tag / asset / pin
    // the script exercises, so strip them from the inherited environment.
    const baseEnv = { ...process.env };
    delete baseEnv.PI_BOLT_VERSION;
    delete baseEnv.PI_BOLT_VARIANT;
    delete baseEnv.PI_BOLT_EXPECTED_SHA256;
    return spawnSync("bash", [this.scriptPath], {
      cwd: this.tmp,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...baseEnv,
        PATH: `${mockbin}${delimiter}${process.env.PATH}`,
        MOCK_CURL_LOG: this.logPath,
        MOCK_FIXTURES_DIR: this.fixturesDir,
        MOCK_SUMS_FILE: this.sumsPath,
        // The mock expects these to always be set (empty = no forced failure).
        MOCK_API_FAIL: "",
        MOCK_REDIRECT_FAIL: "",
        ...extraEnv,
      },
    });
  }

  /** URLs the mock curl was called with, in order. */
  urls() {
    if (!existsSync(this.logPath)) return [];
    return readFileSync(this.logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
  }

  cleanup() {
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

// ---- tests -----------------------------------------------------------------

describe.skipIf(!isLinuxX64)("fetch-pi-bolt.sh", () => {
  it("resolves latest via the GitHub API and installs the default asset", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      // Assumes the test machine is linux-x64 with AVX2 + glibc, so "auto"
      // selects the default (non-baseline, non-musl) asset. The default
      // version is now PINNED, so "latest" must be requested explicitly.
      // The resolved tag lands on bolt-v1.4.9 (the pinned anchor release),
      // so the script's git-recorded anchor would reject this fake-content
      // fixture; pinning the fixture's own hash exercises the "user env
      // overrides the anchor" precedence and keeps the original semantics.
      const r = h.run({
        PI_BOLT_VERSION: "latest",
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64.tar.gz"),
        ),
      });
      expect(r.status).toBe(0);
      const urls = h.urls();
      expect(urls).toContain(API_URL);
      expect(urls).not.toContain(LATEST_URL); // API worked; fallback never needed
      expect(urls).toContain(
        `${REPO}/releases/download/${TAG}/pi-bolt-linux-x64.tar.gz`,
      );
      expect(urls).toContain(`${REPO}/releases/download/${TAG}/SHA256SUMS`);
      expect(readFileSync(join(h.dest, "pi"), "utf8")).toBe(FAKE_PI);
      expect(readFileSync(join(h.dest, "pi-bolt.txt"), "utf8")).toBe(
        MANIFEST + "\n",
      );
      expect(readFileSync(join(h.dest, "package.json"), "utf8")).toBe(PKG_JSON);
      // extracted top-level dir is cleaned up, layout stays flat
      expect(existsSync(join(h.dest, "pi-bolt-linux-x64"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("falls back to the redirect target when the API yields nothing", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      // Env pin (fixture's own hash) so the git-recorded anchor for the
      // resolved bolt-v1.4.9 tag is overridden, preserving the test's
      // original semantics.
      const r = h.run({
        PI_BOLT_VERSION: "latest",
        MOCK_API_FAIL: "1",
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64.tar.gz"),
        ),
      });
      expect(r.status).toBe(0);
      const urls = h.urls();
      expect(urls).toContain(API_URL); // attempted
      expect(urls).toContain(LATEST_URL); // fallback HEAD of the HTML redirect
      expect(urls).toContain(
        `${REPO}/releases/download/${TAG}/pi-bolt-linux-x64.tar.gz`,
      );
      expect(readFileSync(join(h.dest, "pi"), "utf8")).toBe(FAKE_PI);
    } finally {
      h.cleanup();
    }
  });

  it("fails clearly when tag resolution fails completely (API and redirect both yield nothing)", () => {
    const h = new Harness();
    try {
      const r = h.run({
        PI_BOLT_VERSION: "latest",
        MOCK_API_FAIL: "1",
        MOCK_REDIRECT_FAIL: "1",
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("could not resolve a Pi-Bolt release tag");
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("uses the pinned default (bolt-v1.4.9) without any tag resolution", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      const r = h.run({
        // Pinned default tag = bolt-v1.4.9 (the anchor release); the env pin
        // (fixture's own hash) overrides the recorded anchor for this
        // fixture content.
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64.tar.gz"),
        ),
      }); // no PI_BOLT_VERSION → pinned default
      expect(r.status).toBe(0);
      const urls = h.urls();
      expect(urls).not.toContain(API_URL); // pinned tag skips resolution
      expect(urls).not.toContain(LATEST_URL);
      expect(urls).toContain(
        `${REPO}/releases/download/${TAG}/pi-bolt-linux-x64.tar.gz`,
      );
      expect(readFileSync(join(h.dest, "pi"), "utf8")).toBe(FAKE_PI);
    } finally {
      h.cleanup();
    }
  });

  it("bypasses tag resolution entirely for a pinned PI_BOLT_VERSION", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      const r = h.run({ PI_BOLT_VERSION: "bolt-v1.2.3" });
      expect(r.status).toBe(0);
      const urls = h.urls();
      expect(urls).not.toContain(API_URL);
      expect(urls).not.toContain(LATEST_URL);
      expect(urls).toContain(
        `${REPO}/releases/download/bolt-v1.2.3/pi-bolt-linux-x64.tar.gz`,
      );
      expect(readFileSync(join(h.dest, "pi"), "utf8")).toBe(FAKE_PI);
    } finally {
      h.cleanup();
    }
  });

  it("BASELINE REGRESSION: flattens the baseline-layout tarball to DEST/pi", () => {
    const h = new Harness();
    try {
      // Pre-fix, this path died at `chmod +x "$DEST/pi"` after a ~90MB download
      // because the flatten step only looked for the DEFAULT dir name.
      h.fixture("pi-bolt-linux-x64-baseline", {
        piContent: FAKE_PI_BASELINE,
        manifestLine: MANIFEST_BASELINE,
      });
      h.sums();
      // Pinned default tag + real asset name → the recorded anchor for
      // pi-bolt-linux-x64-baseline.tar.gz would fire against this fixture;
      // the env pin (fixture's own hash) preserves the original semantics.
      const r = h.run({
        PI_BOLT_VARIANT: "baseline",
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64-baseline.tar.gz"),
        ),
      });
      expect(r.status).toBe(0);
      const urls = h.urls();
      expect(urls).toContain(
        `${REPO}/releases/download/${TAG}/pi-bolt-linux-x64-baseline.tar.gz`,
      );
      expect(readFileSync(join(h.dest, "pi"), "utf8")).toBe(FAKE_PI_BASELINE);
      expect(readFileSync(join(h.dest, "pi-bolt.txt"), "utf8")).toBe(
        MANIFEST_BASELINE + "\n",
      );
      expect(readFileSync(join(h.dest, "package.json"), "utf8")).toBe(PKG_JSON);
      expect(existsSync(join(h.dest, "pi-bolt-linux-x64-baseline"))).toBe(
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  it("aborts with SHA-256 MISMATCH when the SUMS line does not match", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums(
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef  pi-bolt-linux-x64.tar.gz\n",
      );
      const r = h.run();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("SHA-256 MISMATCH");
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("aborts with PIN MISMATCH when PI_BOLT_EXPECTED_SHA256 does not match", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      const r = h.run({
        PI_BOLT_EXPECTED_SHA256:
          "1111111111111111111111111111111111111111111111111111111111111111",
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("PIN MISMATCH");
      expect(r.stderr).toContain(
        "1111111111111111111111111111111111111111111111111111111111111111",
      );
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("succeeds when PI_BOLT_EXPECTED_SHA256 equals the fixture hash", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      const pin = sha256Hex(join(h.fixturesDir, "pi-bolt-linux-x64.tar.gz"));
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: pin });
      expect(r.status).toBe(0);
      expect(readFileSync(join(h.dest, "pi"), "utf8")).toBe(FAKE_PI);
    } finally {
      h.cleanup();
    }
  });

  it("fails non-zero for a bogus variant (404 asset)", () => {
    const h = new Harness();
    try {
      h.fixture("pi-bolt-linux-x64");
      h.sums();
      const r = h.run({ PI_BOLT_VARIANT: "doesnotexist" });
      expect(r.status).not.toBe(0);
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("fails with a clear error when the tarball layout has no pi executable", () => {
    const h = new Harness();
    try {
      // Baseline-layout fixture whose top-level dir lacks the `pi` file.
      h.fixture("pi-bolt-linux-x64-baseline", { withPi: false });
      h.sums();
      // Env pin (fixture's own hash) so the recorded anchor does NOT fire
      // first; the test's semantics is "fails at the layout check", not
      // "fails at the pin check".
      const r = h.run({
        PI_BOLT_VARIANT: "baseline",
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64-baseline.tar.gz"),
        ),
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("pi-bolt-linux-x64-baseline");
      expect(r.stderr).toContain("may have changed");
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("surfaces the friendly 'no SHA-256 found' error when the SUMS line is missing (not a silent death)", () => {
    const h = new Harness();
    try {
      // Pins the F1 fix: pre-fix, under set -euo pipefail the missing line
      // made grep exit 1 inside the EXPECTED=$(...) pipeline and killed the
      // script silently (zero diagnostics) before the friendly message.
      h.fixture("pi-bolt-linux-x64");
      // Canned SUMS WITHOUT the tarball's line (only another asset).
      h.sums(
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  pi-bolt-linux-arm64.tar.gz\n",
      );
      const r = h.run(); // pinned default tag, no env pin
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(
        "no SHA-256 found for pi-bolt-linux-x64.tar.gz in the release's SHA256SUMS",
      );
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("fails with PIN MISMATCH attributed to the git-recorded anchor when the fixture diverges from the recorded hash", () => {
    const h = new Harness();
    try {
      // Pinned default tag (bolt-v1.4.9), real asset name, NO env pin, and
      // fake fixture content → the hash cannot equal the git-recorded
      // anchor, so the pin check must fail and name the anchor as source.
      h.fixture("pi-bolt-linux-x64");
      h.sums(); // SUMS line matches the fixture (SUMS check passes first)
      const r = h.run();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("PIN MISMATCH");
      expect(r.stderr).toContain("git-recorded anchor for bolt-v1.4.9");
      expect(r.stderr).toContain(
        "6dc3adbed32a866d8edd2c1cc2d6f6be64c6738663d93dc9467de8de9f4e3bb6",
      );
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("re-syncs pi-compiled/ sibling assets on a re-fetch (fresh theme file arrives, stale file gone, pi-start copied)", () => {
    const h = new Harness();
    try {
      // Release payload carries a new theme file and pi-start next to the
      // binary (finding #5: pi-start is a runtime payload member).
      h.fixture("pi-bolt-linux-x64", {
        extraFiles: {
          "theme/fresh-theme.json": '{"name":"fresh"}\n',
          "pi-start": "#!/bin/sh\necho pi-start\n",
        },
      });
      h.sums();
      // Seed a STALE pi-compiled/ from an "older" fetch before running.
      const compiledDir = join(h.dest, "pi-compiled");
      mkdirSync(join(compiledDir, "theme"), { recursive: true });
      writeFileSync(join(compiledDir, "pi"), FAKE_PI);
      chmodSync(join(compiledDir, "pi"), 0o755);
      const staleMarker = join(compiledDir, "theme", "stale-marker.json");
      writeFileSync(staleMarker, "stale\n");
      const r = h.run({
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64.tar.gz"),
        ),
      });
      expect(r.status).toBe(0);
      // Fresh theme file arrived in pi-compiled/theme/...
      expect(
        readFileSync(join(compiledDir, "theme", "fresh-theme.json"), "utf8"),
      ).toBe('{"name":"fresh"}\n');
      // ...the stale marker is GONE (the dir was replaced, not merged)...
      expect(existsSync(staleMarker)).toBe(false);
      // ...and pi-start was copied over.
      expect(readFileSync(join(compiledDir, "pi-start"), "utf8")).toBe(
        "#!/bin/sh\necho pi-start\n",
      );
    } finally {
      h.cleanup();
    }
  });

  it("aborts before extraction when the tarball contains a traversal entry", () => {
    const h = new Harness();
    try {
      h.traversalFixture("pi-bolt-linux-x64"); // entry named "../evil.txt"
      h.sums();
      const r = h.run({
        // Pinned default tag + real asset name + fake content: without this
        // env pin the recorded anchor would fail the fetch BEFORE the
        // traversal guard; the fixture's own hash preserves the guard's
        // semantics.
        PI_BOLT_EXPECTED_SHA256: sha256Hex(
          join(h.fixturesDir, "pi-bolt-linux-x64.tar.gz"),
        ),
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("refusing to extract");
      // "../evil.txt" relative to DEST would land at <tmp>/evil.txt.
      expect(existsSync(join(h.tmp, "evil.txt"))).toBe(false);
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("refuses an escaping pi symlink without executing its target", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const outside = join(h.tmp, "outside-pi");
      const marker = join(h.tmp, "outside-pi-executed");
      writeFileSync(outside, `#!/bin/sh\nprintf executed > "${marker}"\n`);
      chmodSync(outside, 0o755);
      const archive = h.archiveFixture(
        topLevel,
        payloadMembers(topLevel, {
          name: `${topLevel}/pi`,
          type: "2",
          linkname: outside,
          mode: 0o777,
        }),
      );
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("symlink target escapes");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("refuses an escaping symlink plus a child before writing through it", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const outside = join(h.tmp, "outside-link-target");
      mkdirSync(outside);
      const archive = h.archiveFixture(topLevel, [
        ...payloadMembers(topLevel),
        {
          name: `${topLevel}/escape`,
          type: "2",
          linkname: outside,
        },
        { name: `${topLevel}/escape/pwn`, body: "must not escape\n" },
      ]);
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).not.toBe(0);
      expect(existsSync(join(outside, "pwn"))).toBe(false);
      expect(r.stderr).toMatch(/symlink/i);
    } finally {
      h.cleanup();
    }
  });

  it("does not write through a pre-existing destination symlink", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const outside = join(h.tmp, "outside-destination-target");
      mkdirSync(outside);
      const payloadDir = join(h.dest, topLevel);
      mkdirSync(payloadDir, { recursive: true });
      symlinkSync(outside, join(payloadDir, "escape"), "dir");
      const archive = h.archiveFixture(topLevel, [
        ...payloadMembers(topLevel),
        { name: `${topLevel}/escape/pwn`, body: "must not escape\n" },
      ]);
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/symlink/i);
      expect(existsSync(join(outside, "pwn"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("rejects a member beneath an in-tree pre-existing destination symlink", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const inside = join(h.dest, "inside-target");
      mkdirSync(inside, { recursive: true });
      const payloadDir = join(h.dest, topLevel);
      mkdirSync(payloadDir, { recursive: true });
      symlinkSync(inside, join(payloadDir, "escape"), "dir");
      const archive = h.archiveFixture(topLevel, [
        ...payloadMembers(topLevel),
        { name: `${topLevel}/escape/pwn`, body: "must not escape\n" },
      ]);
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/pre-existing symlink|symlink/i);
      expect(existsSync(join(inside, "pwn"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("refuses a hardlink whose target escapes the payload", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const archive = h.archiveFixture(topLevel, [
        // Keep the target as a real archive member so the old extraction and
        // flatten path succeeds; the hardlink TYPE guard is what must reject
        // this otherwise valid-looking payload.
        { name: "outside-pi", body: FAKE_PI, mode: 0o755 },
        ...payloadMembers(topLevel, {
          name: `${topLevel}/pi`,
          type: "1",
          linkname: "../../outside-pi",
        }),
      ]);
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("hardlink member");
      expect(existsSync(join(h.dest, "pi"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it("rejects a directory named pi as a non-regular executable", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const archive = h.archiveFixture(
        topLevel,
        payloadMembers(topLevel, {
          name: `${topLevel}/pi/`,
          type: "5",
          mode: 0o755,
        }),
      );
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("DEST/pi is not a regular file");
      expect(lstatSync(join(h.dest, "pi")).isDirectory()).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it("keeps an in-tree archive link usable on a re-fetch", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const archive = h.archiveFixture(topLevel, [
        ...payloadMembers(topLevel),
        { name: `${topLevel}/theme/real.json`, body: '{"ok":true}\n' },
        {
          name: `${topLevel}/theme/link.json`,
          type: "2",
          linkname: "real.json",
        },
      ]);
      h.sums();
      const env = { PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) };
      expect(h.run(env).status).toBe(0);
      expect(h.run(env).status).toBe(0);
      const link = join(h.dest, "theme", "link.json");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(link, "utf8")).toBe('{"ok":true}\n');
    } finally {
      h.cleanup();
    }
  });

  it("preserves a symlink whose target stays inside the payload", () => {
    const h = new Harness();
    try {
      const topLevel = "pi-bolt-linux-x64";
      const members = payloadMembers(topLevel);
      members.push(
        {
          name: `${topLevel}/theme/real.json`,
          body: '{"ok":true}\n',
        },
        {
          name: `${topLevel}/theme/link.json`,
          type: "2",
          linkname: "real.json",
        },
      );
      const archive = h.archiveFixture(topLevel, members);
      h.sums();
      const r = h.run({ PI_BOLT_EXPECTED_SHA256: sha256Hex(archive) });
      expect(r.status).toBe(0);
      const link = join(h.dest, "theme", "link.json");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(link, "utf8")).toBe('{"ok":true}\n');
    } finally {
      h.cleanup();
    }
  });
});
