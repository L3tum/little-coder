#!/usr/bin/env node
/**
 * Upstream update tool for the vendored planner (vendor/plannotator).
 *
 * HOW THE VENDORING WORKS (full story: vendor/plannotator/VENDORING.md)
 *   - vendor/plannotator/ is the authoritative copy of @plannotator/pi-extension:
 *     a pristine npm unpack of one upstream version plus little-coder's local
 *     edits baked in (the converted postinstall patches, the three tsc stubs,
 *     a locally authored VENDORING.md, and this file's manifest).
 *   - vendor/plannotator/UPSTREAM-SHA256SUMS records the SHA-256 of EVERY file
 *     of the pristine upstream import (paths relative to vendor/plannotator;
 *     node_modules/ and dot-directories excluded). It is what makes "was this
 *     file edited locally?" a mechanical question.
 *
 * WHAT THIS SCRIPT DOES
 *   --check                 print the vendored version vs the npm registry
 *                           latest (no writes).
 *   --to <version>          refresh vendor/plannotator from that registry
 *   --latest                version. Tarball fetched over HTTPS, sha512
 *                           integrity verified against registry metadata.
 *   --force                 overwrite locally-edited files instead of stopping.
 *   --dry-run               print the plan (writes/deletes/conflicts) only.
 *
 *   MERGE RULE (manifest-based three-way, deliberately the simple honest one):
 *     every file the new upstream ships —
 *       current content == manifest hash (pristine, or absent) -> overwrite
 *       current content != manifest hash (LOCAL EDIT)           -> CONFLICT:
 *         the local edit would be lost, so without --force the script stops
 *         BEFORE writing anything and lists the conflicting files for a human
 *         to re-apply the edits onto the new version.
 *     files upstream deleted   -> deleted locally too when pristine, otherwise
 *                                 a conflict.
 *     files only we have (VENDORING.md, node_modules/, manifest) -> untouched.
 *   A fresh manifest for the new version is written after a successful refresh.
 *
 *   Local `node_modules/` inside the vendor tree and the promoted direct
 *   dependencies in the root package.json are NOT updated here — after any
 *   version bump the script prints the upstream dependency-list diff so the
 *   human reviewer updates those deliberately.
 *
 * The network layer (registry metadata + tarball) is thin and separate; the
 * refresh logic (planRefresh/applyRefresh/refreshFromUnpacked) is pure
 * filesystem work exercised hermetically by scripts/vendor-plannotator.test.mjs.
 * Everything that touches the disk by NAME is guarded: manifest keys are
 * validated at parse time and re-checked before writes/deletes, and unpackTarball
 * refuses archives with absolute/".." members or symlink/hardlink member types
 * — a crafted manifest or a malicious (registry-signed) tarball must never be
 * able to read, write, or delete OUTSIDE vendor/plannotator.
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  atomicWriteText,
  canonicalizePath,
  isPathWithin,
  withDirectoryAnchor,
} from "../.pi/extensions/_shared/atomic-write.mjs";

const REGISTRY_META_URL =
  "https://registry.npmjs.org/@plannotator%2fpi-extension";
export const MANIFEST_FILE = "UPSTREAM-SHA256SUMS";

/**
 * @typedef {object} RefreshConflict
 * @property {string} path
 * @property {string} reason
 * @typedef {object} RefreshPlan
 * @property {string[]} writes
 * @property {string[]} deletes
 * @property {RefreshConflict[]} conflicts
 * @property {number} unchanged
 * @typedef {object} RefreshPlanInput
 * @property {string[]} writes
 * @property {string[]} deletes
 * @property {RefreshConflict[]} [conflicts]
 * @property {number} [unchanged]
 * @typedef {object} RefreshResult
 * @property {RefreshPlan} plan
 * @property {{ written: number, deleted: number } | null} applied
 */

/** Default vendor root: <repo>/vendor/plannotator (relative to this script). */
export function defaultVendorDir() {
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "vendor",
    "plannotator",
  );
}

/** @param {string} path @returns {string} */
export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Relative paths of every regular file under dir, sorted; skips node_modules,
 *  dot-directories, and the manifest itself (all vendor-local, never upstream). */
/** @param {string} dir @param {string} [prefix] @returns {string[]} */
export function listFiles(dir, prefix = "") {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = prefix ? `${prefix}${sep}${name}` : name;
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      out.push(...listFiles(abs, rel));
    } else if (st.isFile()) {
      if (prefix === "" && name === MANIFEST_FILE) continue;
      out.push(rel);
    }
  }
  return out.sort();
}

/** @param {string} path @returns {import("node:fs").Stats | null} */
function vendorLstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Validate one vendor-relative path (manifest key or plan entry): it must be
 * non-empty, relative, free of ".." segments, and — when a base dir is given
 * — resolve INSIDE that base. These paths are joined onto the vendor dir for
 * READS (sha256File) and, with --force, DELETES, so a crafted manifest must
 * not be able to point at ~/.ssh/authorized_keys. Throws on anything unsafe.
 * Symlinked targets and ancestors are rejected as well as lexical escapes.
 */
/** @param {string} rel @param {string | null} [baseDir] @param {string} [what] @returns {string} */
export function assertSafeVendorRelPath(
  rel,
  baseDir = null,
  what = "manifest key",
) {
  const segments = rel.split(/[\\/]/);
  if (rel.length === 0 || isAbsolute(rel) || segments.includes("..")) {
    throw new Error(
      `unsafe ${what}: ${JSON.stringify(rel)} — absolute paths and ".." segments are rejected`,
    );
  }
  if (baseDir) {
    const base = resolve(baseDir);
    const candidate = resolve(base, rel);
    const relCheck = relative(base, candidate);
    if (
      relCheck === "" ||
      relCheck === ".." ||
      relCheck.startsWith(`..${sep}`) ||
      isAbsolute(relCheck)
    ) {
      throw new Error(
        `unsafe ${what}: ${JSON.stringify(rel)} resolves outside ${base}`,
      );
    }

    // lstat is intentional: existsSync follows both live and dangling links.
    // Reject a linked target and every linked parent before any read or write
    // can be redirected outside the vendor tree.
    if (vendorLstatOrNull(candidate)?.isSymbolicLink()) {
      throw new Error(
        `unsafe ${what}: symlinked target ${JSON.stringify(rel)} in ${base}`,
      );
    }
    const parent = dirname(candidate);
    const canonicalBase = canonicalizePath(base);
    const canonicalParent = canonicalizePath(parent);
    const canonicalCandidate = canonicalizePath(candidate);
    if (
      canonicalBase.invalid ||
      canonicalBase.dangling ||
      canonicalParent.invalid ||
      canonicalParent.dangling ||
      canonicalCandidate.invalid ||
      canonicalCandidate.dangling
    ) {
      throw new Error(
        `unsafe ${what}: invalid or dangling path ${JSON.stringify(rel)} in ${base}`,
      );
    }
    if (canonicalParent.path !== parent) {
      throw new Error(
        `unsafe ${what}: symlinked ancestor for ${JSON.stringify(rel)} in ${base}`,
      );
    }
    if (
      !isPathWithin(canonicalBase.path, canonicalParent.path) ||
      !isPathWithin(canonicalBase.path, canonicalCandidate.path) ||
      canonicalCandidate.path === canonicalBase.path
    ) {
      throw new Error(
        `unsafe ${what}: ${JSON.stringify(rel)} resolves outside ${base}`,
      );
    }
  }
  return rel;
}

/**
 * Parse a sha256sum-format manifest. EVERY key is validated at parse time
 * (see assertSafeVendorRelPath): absolute keys and ".." segments are always
 * rejected; when `vendorDir` is given the resolved-containment check runs
 * too. A manifest that fails validation throws — callers must not get a
 * partially-trusted map back, because planRefresh reads AND (with --force)
 * deletes everything it contains.
 */
/** @param {string} text @param {string | null} [vendorDir] @returns {Map<string, string>} */
export function parseManifest(text, vendorDir = null) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // sha256sum format: "<hex>  <path>" (two spaces) or "<hex> *<path>"
    const m = trimmed.match(/^([0-9a-f]{64}) [ *](.+)$/);
    if (m) {
      assertSafeVendorRelPath(m[2], vendorDir);
      map.set(m[2], m[1]);
    }
  }
  return map;
}

/** @param {Map<string, string>} map @returns {string} */
export function renderManifest(map) {
  const header =
    "# SHA-256 manifest of the PRISTINE upstream @plannotator/pi-extension\n" +
    "# import for vendor/plannotator (node_modules/ and dotfiles excluded).\n" +
    "# Written by scripts/vendor-plannotator.mjs — do not hand-edit: files whose\n" +
    "# content stops matching this manifest count as LOCAL EDITS, which the\n" +
    "# update tool refuses to overwrite without --force. See VENDORING.md.\n";
  const lines = [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([p, h]) => `${h}  ${p}`)
    .join("\n");
  return `${header}${lines}\n`;
}

/**
 * Compute the refresh plan. Pure: reads only.
 *
 * `conflicts` (files whose local content differs from the manifest) is ALWAYS
 * reported. Without `force` they are excluded from writes/deletes — the
 * caller must stop. With `force` they are additionally included (upstream
 * wins: overwrite where upstream ships the file, delete where upstream
 * removed it), so the plan IS the full "adopt upstream" changeset.
 *
 * @param {string} vendorDir
 * @param {string} newRoot unpacked new upstream package root
 * @param {{force?: boolean}} [opts]
 * @returns {RefreshPlan}
 */
export function planRefresh(vendorDir, newRoot, { force = false } = {}) {
  assertNoSymlinks(newRoot, "upstream root");
  assertSafeVendorRelPath(MANIFEST_FILE, vendorDir, "manifest");
  const manifestPath = join(vendorDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `${manifestPath} is missing — cannot tell pristine from locally-edited files`,
    );
  }
  // Parse-time validation rejects keys that could escape vendorDir; the
  // delete loop below still re-checks before any plan entry is produced
  // (belt and suspenders — plan output must be safe to hand applyRefresh).
  const manifest = parseManifest(readFileSync(manifestPath, "utf8"), vendorDir);
  const newFiles = listFiles(newRoot);
  const newSet = new Set(newFiles);

  /** @type {string[]} */
  const writes = [];
  /** @type {string[]} */
  const deletes = [];
  /** @type {RefreshConflict[]} */
  const conflicts = [];
  let unchanged = 0;

  for (const rel of newFiles) {
    assertSafeVendorRelPath(rel, vendorDir, "plan entry");
    const curPath = join(vendorDir, rel);
    const newPath = join(newRoot, rel);
    const newSha = sha256File(newPath);
    if (!existsSync(curPath)) {
      writes.push(rel); // new upstream file (or previously deleted)
      continue;
    }
    const curSha = sha256File(curPath);
    if (curSha === newSha) {
      unchanged++;
      continue;
    }
    const tracked = manifest.get(rel);
    const localEdit =
      tracked === undefined
        ? "untracked local content where upstream ships a file"
        : curSha !== tracked
          ? "locally edited (differs from manifest)"
          : null;
    if (localEdit !== null) {
      conflicts.push({ path: rel, reason: localEdit });
      if (force) writes.push(rel); // --force: upstream wins
      continue;
    }
    writes.push(rel); // pristine, safe to replace
  }

  for (const rel of manifest.keys()) {
    if (newSet.has(rel)) continue;
    assertSafeVendorRelPath(rel, vendorDir); // belt: this feeds deletes
    const curPath = join(vendorDir, rel);
    if (!existsSync(curPath)) continue; // upstream removed, we removed: nothing
    if (sha256File(curPath) !== manifest.get(rel)) {
      conflicts.push({
        path: rel,
        reason: "upstream removed it but the local copy is edited",
      });
      if (force) deletes.push(rel); // --force: upstream wins
      continue;
    }
    deletes.push(rel); // upstream removed it, locally pristine
  }

  return { writes, deletes, conflicts, unchanged };
}

/** @param {string} newRoot @param {string} rel @returns {{ buf: Buffer, mode: number }} */
function readUpstreamFile(newRoot, rel) {
  assertNoSymlinks(newRoot, "upstream root");
  const source = join(newRoot, rel);
  const st = vendorLstatOrNull(source);
  if (st === null || !st.isFile() || st.isSymbolicLink()) {
    throw new Error(`upstream source is not a regular file: ${source}`);
  }
  return { buf: readFileSync(source), mode: st.mode & 0o777 };
}

/** @param {string} vendorDir @param {string} rel */
function removeVendorFile(vendorDir, rel) {
  assertSafeVendorRelPath(rel, vendorDir, "plan entry");
  const dest = join(vendorDir, rel);
  const parent = dirname(dest);
  const parentStat = vendorLstatOrNull(parent);
  if (parentStat === null) return;
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new Error(`unsafe vendor delete parent: ${parent}`);
  }
  withDirectoryAnchor(parent, parentStat, (anchorParent) => {
    // Re-check the alias after pinning the directory, then unlink only the
    // directory entry. A final symlink is never followed by this mutation.
    assertSafeVendorRelPath(rel, vendorDir, "plan entry");
    const anchoredDest = join(anchorParent, basename(dest));
    const entry = vendorLstatOrNull(anchoredDest);
    if (entry === null) return;
    if (entry.isSymbolicLink()) {
      throw new Error(`refusing to delete symlinked vendor target: ${dest}`);
    }
    rmSync(anchoredDest, { force: true });
  });
}

/**
 * Execute a planRefresh(). Returns counts. Re-validates every planned path
 * against the vendor dir right before the write/delete (a hand-built or
 * tampered plan cannot turn this function into an outside-the-tree rm).
 */
/** @param {string} vendorDir @param {string} newRoot @param {RefreshPlanInput} plan @returns {{ written: number, deleted: number }} */
export function applyRefresh(vendorDir, newRoot, plan) {
  // Preflight the complete hand-built plan before the first mutation. Each
  // path is checked again immediately before its own write or delete.
  if (plan.writes.length > 0) {
    assertNoSymlinks(newRoot, "upstream root");
  }
  for (const rel of [...plan.writes, ...plan.deletes]) {
    assertSafeVendorRelPath(rel, vendorDir, "plan entry");
  }
  for (const rel of plan.writes) {
    assertSafeVendorRelPath(rel, vendorDir, "plan entry");
    const dest = join(vendorDir, rel);
    const source = readUpstreamFile(newRoot, rel);
    atomicWriteText(dest, source.buf, {
      rejectSymlinkedParents: true,
      mode: source.mode,
    });
  }
  for (const rel of plan.deletes) {
    removeVendorFile(vendorDir, rel);
  }
  return { written: plan.writes.length, deleted: plan.deletes.length };
}

/**
 * Full offline refresh: plan, refuse on conflicts (unless force), apply, and
 * write the fresh manifest for the new upstream.
 *
 * @param {string} vendorDir
 * @param {string} newRoot
 * @param {{force?: boolean}} [opts]
 * @returns {RefreshResult}
 */
export function refreshFromUnpacked(
  vendorDir,
  newRoot,
  { force = false } = {},
) {
  const plan = planRefresh(vendorDir, newRoot, { force });
  if (!force && plan.conflicts.length > 0) {
    return { plan, applied: null };
  }
  const applied = applyRefresh(vendorDir, newRoot, plan);
  /** @type {Map<string, string>} */
  const manifest = new Map();
  for (const rel of listFiles(newRoot))
    manifest.set(rel, sha256File(join(newRoot, rel)));
  const manifestPath = join(vendorDir, MANIFEST_FILE);
  assertSafeVendorRelPath(MANIFEST_FILE, vendorDir, "manifest");
  atomicWriteText(manifestPath, renderManifest(manifest), {
    rejectSymlinkedParents: true,
    mode: statSync(manifestPath).mode & 0o777,
  });
  return { plan, applied };
}

// ---------------------------------------------------------------------------
// Registry + tarball layer (network; kept out of the tested refresh logic)
// ---------------------------------------------------------------------------

export async function fetchRegistryMeta() {
  const res = await fetch(REGISTRY_META_URL, {
    headers: {
      accept: "application/vnd.npm.install-v1+json, application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`registry metadata fetch failed: HTTP ${res.status}`);
  }
  return await res.json();
}

export async function latestVersion() {
  const meta = await fetchRegistryMeta();
  if (!meta?.["dist-tags"]?.latest) {
    throw new Error("registry metadata has no dist-tags.latest");
  }
  return meta["dist-tags"].latest;
}

/** @param {string} tgzPath @param {string} integrity @returns {true} */
export function verifyIntegrity(tgzPath, integrity) {
  if (!integrity || !integrity.startsWith("sha512-")) {
    throw new Error(`unsupported integrity value: ${integrity}`);
  }
  const want = integrity.slice("sha512-".length);
  const got = createHash("sha512")
    .update(readFileSync(tgzPath))
    .digest("base64");
  if (got !== want) {
    throw new Error(
      `tarball integrity mismatch (sha512) for ${tgzPath} — refusing to unpack`,
    );
  }
  return true;
}

/** @param {string} url @param {string} destPath @returns {Promise<number>} */
export async function download(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  atomicWriteText(destPath, buf, { rejectSymlinkedParents: true });
  return buf.byteLength;
}

/** Refuse a tarball BEFORE extracting it: no absolute members, no ".."
 *  traversal members, and no symlink/hardlink member TYPES. Member names
 *  come from `tar -tzf` (one name per line, exact); member types from
 *  `tar -tzvf`, whose first field is the mode string whose leading char is
 *  the type: 'l' symlink, 'h' hardlink. Registry tarballs contain neither
 *  (npm records symlink/hardlink members as their target file at pack time);
 *  a symlink member would otherwise survive unpacking, be followed by
 *  listFiles/cpSync, and import FOREIGN file contents into vendor/. */
/** @param {string} tgzPath */
function guardTarballMembers(tgzPath) {
  /** @param {string} flag @returns {string} */
  const list = (flag) => {
    try {
      return execFileSync("tar", [flag, tgzPath], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
    } catch {
      throw new Error(
        `${tgzPath} cannot be inspected with "tar ${flag}" (corrupt archive?) — refusing to unpack an archive whose members we cannot check`,
      );
    }
  };
  for (const name of list("-tzf").split("\n")) {
    if (!name) continue;
    if (isAbsolute(name) || /(^|\/)\.\.(\/|$)/.test(name)) {
      throw new Error(
        `${tgzPath} has an absolute or ".."-traversing member (${JSON.stringify(name)}) — refusing to unpack`,
      );
    }
  }
  for (const line of list("-tzvf").split("\n")) {
    if (!line) continue;
    if (line[0] === "l" || line[0] === "h") {
      throw new Error(
        `${tgzPath} contains a symlink/hardlink member (${JSON.stringify(line)}) — registry tarballs do not; refusing to unpack`,
      );
    }
  }
}

/** Post-extraction belt: walk an unpacked tree and abort on ANY symlink
 *  (lstat semantics — dangling links count). Catches symlink members even
 *  if a listing-based pre-check were ever bypassed. */
/** @param {string} dir @param {string} [what] */
export function assertNoSymlinks(dir, what = "unpacked archive") {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      throw new Error(
        `${what} contains a symlink at ${abs} — refusing to use it`,
      );
    }
    if (ent.isDirectory()) assertNoSymlinks(abs, what);
  }
}

/** npm tarballs unpack to `<dest>/package/`. Returns that dir. */
/** @param {string} tgzPath @param {string} destDir @returns {string} */
export function unpackTarball(tgzPath, destDir) {
  guardTarballMembers(tgzPath); // refuse flagged archives BEFORE extraction
  mkdirSync(destDir, { recursive: true });
  execFileSync("tar", ["xzf", tgzPath, "-C", destDir], { stdio: "pipe" });
  const root = join(destDir, "package");
  if (!existsSync(join(root, "package.json"))) {
    throw new Error(`${tgzPath} did not unpack to package/package.json`);
  }
  assertNoSymlinks(destDir); // belt AFTER extraction
  return root;
}

/** @param {string} vendorDir @returns {string} */
export function vendoredVersion(vendorDir) {
  try {
    return JSON.parse(readFileSync(join(vendorDir, "package.json"), "utf8"))
      .version;
  } catch {
    return "(unreadable)";
  }
}

/** @param {string} pkgRoot @returns {Record<string, string>} */
function upstreamDeps(pkgRoot) {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
  return {
    ...(pkg.dependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
  };
}

/** @param {Record<string, string>} before @param {Record<string, string>} after @returns {string[]} */
function diffDeps(before, after) {
  /** @type {string[]} */
  const lines = [];
  for (const [name, range] of Object.entries(after)) {
    if (!(name in before)) lines.push(`  + ${name}@${range}`);
    else if (before[name] !== range)
      lines.push(`  ~ ${name}: ${before[name]} -> ${range}`);
  }
  for (const name of Object.keys(before)) {
    if (!(name in after)) lines.push(`  - ${name}@${before[name]}`);
  }
  return lines;
}

/**
 * Derive the LOCAL-EDIT list of a vendor tree straight from its manifest:
 * tracked files whose current content no longer matches the recorded pristine
 * upstream hash. "Baked-in upstream patches" are just local edits this lists —
 * VENDORING.md documents each one's purpose, and
 * .pi/extensions/plan-mode/index.test.ts asserts the list itself (a baked
 * patch silently lost upstream would otherwise rot unnoticed). Pure: reads
 * only.
 *
 * @param {string} vendorDir
 * @returns {{path: string, sha256: string}[]} sorted by path
 */
export function getVendorPatches(vendorDir) {
  const manifest = parseManifest(
    readFileSync(join(vendorDir, MANIFEST_FILE), "utf8"),
    vendorDir,
  );
  const out = [];
  for (const [rel, pristine] of [...manifest.entries()].sort()) {
    const abs = join(vendorDir, rel);
    if (!existsSync(abs)) continue; // upstream-removed: planRefresh's domain
    if (sha256File(abs) !== pristine)
      out.push({ path: rel, sha256: sha256File(abs) });
  }
  return out;
}

/** @param {string[]} argv @returns {Promise<number>} */
async function main(argv) {
  const args = argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  /** @param {string} name @returns {string | undefined} */
  const flagValue = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const force = flags.has("--force");
  const vendorDir = flagValue("--vendor-dir") ?? defaultVendorDir();
  const checkOnly =
    flags.has("--check") && !flags.has("--to") && !flags.has("--latest");
  const wantTo = flagValue("--to") ?? (flags.has("--latest") ? "latest" : null);

  if (!existsSync(join(vendorDir, "package.json"))) {
    console.error(`vendor package not found at ${vendorDir}`);
    return 1;
  }
  if (!checkOnly && !wantTo) {
    console.log(
      "usage: node scripts/vendor-plannotator.mjs --check | --to <version> | --latest [--force] [--dry-run] [--vendor-dir <dir>]",
    );
    return 0;
  }

  const vendored = vendoredVersion(vendorDir);
  let meta;
  try {
    meta = await fetchRegistryMeta();
  } catch (e) {
    console.error(
      `--check needs the npm registry (${REGISTRY_META_URL}): ${e.message}`,
    );
    return 1;
  }
  const latest = meta?.["dist-tags"]?.latest ?? "(unknown)";

  if (checkOnly) {
    console.log(`@plannotator/pi-extension`);
    console.log(`  vendored: ${vendored}  (vendor/plannotator/package.json)`);
    console.log(`  latest:   ${latest}  (npm registry dist-tags.latest)`);
    if (vendored === latest) console.log("  status:   up to date");
    else
      console.log(
        `  status:   OUT OF DATE — run: node scripts/vendor-plannotator.mjs --to ${latest}`,
      );
    return 0;
  }

  const target = wantTo === "latest" ? latest : wantTo;
  const versionMeta = meta?.versions?.[target];
  if (!versionMeta?.dist?.tarball) {
    console.error(`version ${target} not found in registry metadata`);
    return 1;
  }
  console.log(`@plannotator/pi-extension: ${vendored} -> ${target}`);
  if (target === vendored && !force) {
    console.log("already at that version (use --force to re-import)");
    return 0;
  }

  const tmp = mkdtempSync(join(tmpdir(), "vendor-plannotator-"));
  try {
    const tgz = join(tmp, "package.tgz");
    const bytes = await download(versionMeta.dist.tarball, tgz);
    verifyIntegrity(tgz, versionMeta.dist.integrity);
    console.log(
      `  downloaded ${(bytes / 1024 / 1024).toFixed(1)} MB (sha512 integrity OK)`,
    );
    const newRoot = unpackTarball(tgz, join(tmp, "unpack"));

    const beforeDeps = upstreamDeps(vendorDir);
    const afterDeps = upstreamDeps(newRoot);
    const { plan, applied } = refreshFromUnpacked(vendorDir, newRoot, {
      force,
    });

    if (applied === null) {
      console.error(
        `\nCONFLICTS (${plan.conflicts.length}) — local edits the refresh would overwrite. Nothing was written.`,
      );
      for (const c of plan.conflicts) {
        console.error(`  ${c.path} — ${c.reason}`);
      }
      console.error(
        "\nRe-apply these edits onto the new upstream text (VENDORING.md lists\n" +
          "every local modification), refresh UPSTREAM-SHA256SUMS for the\n" +
          "re-applied state, and re-run. --force overwrites them instead.",
      );
      return 1;
    }

    console.log(
      `  updated ${plan.writes.length} file(s), deleted ${plan.deletes.length} (upstream removals), ` +
        `${plan.unchanged} unchanged` +
        (plan.conflicts.length > 0
          ? `, ${plan.conflicts.length} conflict(s) FORCE-OVERWRITTEN`
          : ""),
    );
    const depChanges = diffDeps(beforeDeps, afterDeps);
    console.log(
      depChanges.length === 0
        ? "  upstream dependencies: unchanged"
        : "  upstream dependency changes (review!):\n" + depChanges.join("\n"),
    );
    console.log(
      "  reminder: vendor/plannotator/node_modules/ and the promoted direct\n" +
        "  dependencies in the root package.json are NOT touched by this script —\n" +
        "  reconcile them manually, then run npm install and the test suite.",
    );
    console.log(
      `  wrote a fresh ${MANIFEST_FILE}. Review with: git diff vendor/plannotator`,
    );
    return 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// --dry-run support: wrap refreshFromUnpacked so the plan prints and nothing
// is written. (Kept out of main() to keep the flow readable.)
/** @param {string[]} argv @returns {Promise<number>} */
async function mainWithDryRun(argv) {
  const args = argv.slice(2);
  if (!args.includes("--dry-run")) return main(argv);
  const vi = args.indexOf("--vendor-dir");
  // Dry-run runs the real refresh against a throwaway COPY of the vendor tree,
  // so the plan output is exactly what the real run would do — and the real
  // tree is guaranteed untouched.
  const vendorDir = vi >= 0 ? args[vi + 1] : defaultVendorDir();
  const tmp = mkdtempSync(join(tmpdir(), "vendor-plannotator-dryrun-"));
  const copy = join(tmp, "plannotator");
  cpSync(vendorDir, copy, { recursive: true });
  const forwarded =
    vi >= 0
      ? [
          argv[0],
          argv[1],
          ...args.slice(0, vi),
          "--vendor-dir",
          copy,
          ...args.slice(vi + 2),
        ]
      : [...argv, "--vendor-dir", copy];
  try {
    const code = await main(forwarded);
    console.log(
      "(--dry-run ran against a throwaway copy — the real vendor tree is untouched)",
    );
    return code;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mainWithDryRun(process.argv).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`vendor-plannotator: ${e?.message ?? e}`);
      process.exit(1);
    },
  );
}
