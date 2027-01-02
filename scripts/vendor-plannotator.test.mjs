import { describe, expect, it } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  MANIFEST_FILE,
  applyRefresh,
  assertNoSymlinks,
  parseManifest,
  planRefresh,
  refreshFromUnpacked,
  renderManifest,
  sha256File,
  unpackTarball,
  vendoredVersion,
  verifyIntegrity,
} from "./vendor-plannotator.mjs";

function mktmp() {
  return mkdtempSync(join(tmpdir(), "vendtool-test-"));
}

/** @param {string} dir @param {string} rel @param {string | Buffer} content @returns {string} */
function put(dir, rel, content) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/** @param {string} s */
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Build a fake vendor tree + a fake unpacked upstream. */
function fixture() {
  const root = mktmp();
  const vendor = join(root, "vendor");
  const upstream = join(root, "package"); // tarball-style root
  mkdirSync(vendor, { recursive: true });
  mkdirSync(upstream, { recursive: true });

  // upstream v2 ships:
  put(
    upstream,
    "package.json",
    '{"name":"@plannotator/pi-extension","version":"2.0.0"}',
  );
  put(upstream, "index.ts", "// v2 index\n");
  put(upstream, "plannotator.json", '{"v":2}\n');
  put(upstream, "generated/config.ts", "// v2 config\n");

  // vendor currently holds v1 with local edits:
  put(
    vendor,
    "package.json",
    '{"name":"@plannotator/pi-extension","version":"1.0.0"}',
  );
  put(vendor, "index.ts", "// v1 index — LOCAL EDIT\n"); // edited
  put(vendor, "plannotator.json", '{"v":1}\n'); // pristine
  put(vendor, "generated/config.ts", "// v1 config\n"); // pristine
  put(vendor, "todo-only-local.txt", "removed upstream, kept\n"); // upstream dropped it, pristine
  put(vendor, "VENDORING.md", "# ours\n"); // never tracked
  put(vendor, "node_modules/parse5/package.json", "{}"); // never tracked

  writeFileSync(
    join(vendor, MANIFEST_FILE),
    renderManifest(
      new Map([
        [
          "package.json",
          sha256('{"name":"@plannotator/pi-extension","version":"1.0.0"}'),
        ],
        ["index.ts", sha256("// v1 index\n")], // v1 pristine hash; local differs => edit
        ["plannotator.json", sha256('{"v":1}\n')],
        ["generated/config.ts", sha256("// v1 config\n")],
        ["todo-only-local.txt", sha256("removed upstream, kept\n")],
      ]),
    ),
  );
  return {
    root,
    vendor,
    upstream,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("manifest round-trip", () => {
  it("survives render/parse with comments and CRLF-safe content", () => {
    const map = new Map([
      ["a.ts", "a".repeat(64)],
      ["dir/b.ts", "b".repeat(64)],
    ]);
    const parsed = parseManifest(renderManifest(map));
    expect([...parsed.entries()].sort()).toEqual([...map.entries()].sort());
  });
  it("ignores comments/blank lines and accepts the star form", () => {
    const h = "c".repeat(64);
    expect(
      [...parseManifest(`# comment\n\n${h}  x.ts\n${h} *y.ts\n`)].sort(),
    ).toEqual([
      ["x.ts", h],
      ["y.ts", h],
    ]);
  });
});

describe("planRefresh", () => {
  it("plans overwrites only for pristine-differing files; flags local edits", () => {
    const h = fixture();
    try {
      const plan = planRefresh(h.vendor, h.upstream);
      // package.json/pristine files differ from v2 => overwrite
      expect(plan.writes).toEqual(
        expect.arrayContaining([
          "package.json",
          "plannotator.json",
          "generated/config.ts",
        ]),
      );
      // index.ts is locally edited => conflict, never a write
      expect(plan.writes).not.toContain("index.ts");
      expect(plan.conflicts).toEqual([
        { path: "index.ts", reason: "locally edited (differs from manifest)" },
      ]);
      // upstream removed it, locally pristine => delete
      expect(plan.deletes).toEqual(["todo-only-local.txt"]);
      expect(plan.unchanged).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it("plans nothing when vendor already matches upstream", () => {
    const h = fixture();
    try {
      // Make vendor identical to upstream and re-manifest it:
      const { plan, applied } = refreshFromUnpacked(h.vendor, h.upstream, {
        force: true,
      });
      expect(applied).not.toBeNull();
      expect(plan.unchanged).toBe(0);
      const again = planRefresh(h.vendor, h.upstream);
      expect(again.writes).toEqual([]);
      expect(again.deletes).toEqual([]);
      expect(again.conflicts).toEqual([]);
      expect(again.unchanged).toBe(4); // all four upstream files, unchanged
    } finally {
      h.cleanup();
    }
  });

  it("treats untracked local content at an upstream path as a conflict", () => {
    const h = fixture();
    try {
      rmSync(join(h.vendor, MANIFEST_FILE));
      writeFileSync(
        join(h.vendor, MANIFEST_FILE),
        renderManifest(
          new Map([
            ["plannotator.json", sha256('{"v":1}\n')],
            ["generated/config.ts", sha256("// v1 config\n")],
            ["todo-only-local.txt", sha256("removed upstream, kept\n")],
          ]),
        ),
      );
      const plan = planRefresh(h.vendor, h.upstream);
      expect(plan.conflicts.map((c) => c.path)).toContain("package.json");
      expect(plan.conflicts.map((c) => c.path)).toContain("index.ts");
    } finally {
      h.cleanup();
    }
  });

  it("refuses to delete locally-edited files that upstream removed", () => {
    const h = fixture();
    try {
      writeFileSync(join(h.vendor, "todo-only-local.txt"), "we edited it\n");
      const plan = planRefresh(h.vendor, h.upstream);
      expect(plan.deletes).toEqual([]);
      expect(plan.conflicts).toContainEqual({
        path: "todo-only-local.txt",
        reason: "upstream removed it but the local copy is edited",
      });
    } finally {
      h.cleanup();
    }
  });

  it("errors when the manifest is missing (no silent clobber)", () => {
    const h = fixture();
    try {
      rmSync(join(h.vendor, MANIFEST_FILE));
      expect(() => planRefresh(h.vendor, h.upstream)).toThrowError(
        /UPSTREAM-SHA256SUMS is missing/,
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("refreshFromUnpacked", () => {
  it("without --force: writes NOTHING when there are conflicts", () => {
    const h = fixture();
    try {
      const before = readFileSync(join(h.vendor, "plannotator.json"), "utf8");
      const { plan, applied } = refreshFromUnpacked(h.vendor, h.upstream);
      expect(applied).toBeNull();
      expect(plan.conflicts.length).toBe(1);
      expect(readFileSync(join(h.vendor, "plannotator.json"), "utf8")).toBe(
        before,
      );
      expect(readFileSync(join(h.vendor, "index.ts"), "utf8")).toContain(
        "LOCAL EDIT",
      );
    } finally {
      h.cleanup();
    }
  });

  it("with --force: applies, preserves local-only files, re-manifests", () => {
    const h = fixture();
    try {
      const { applied } = refreshFromUnpacked(h.vendor, h.upstream, {
        force: true,
      });
      expect(applied).toEqual({ written: 4, deleted: 1 });
      // upstream content is now v2
      expect(readFileSync(join(h.vendor, "index.ts"), "utf8")).toBe(
        "// v2 index\n",
      );
      expect(existsSync(join(h.vendor, "todo-only-local.txt"))).toBe(false);
      // local-only files survive
      expect(readFileSync(join(h.vendor, "VENDORING.md"), "utf8")).toBe(
        "# ours\n",
      );
      expect(
        existsSync(join(h.vendor, "node_modules/parse5/package.json")),
      ).toBe(true);
      // the fresh manifest describes the NEW pristine upstream (so the forced
      // overwrite of index.ts is now the baseline, not a local edit)
      const plan2 = planRefresh(h.vendor, h.upstream);
      expect(plan2.writes).toEqual([]);
      expect(plan2.conflicts).toEqual([]);
      expect(plan2.unchanged).toBe(4);
      expect(vendoredVersion(h.vendor)).toBe("2.0.0");
    } finally {
      h.cleanup();
    }
  });
});

describe("symlinked vendor paths", () => {
  it("refresh refuses a symlinked vendor subdirectory and preserves the outside file", () => {
    const h = fixture();
    try {
      const outside = join(h.root, "outside");
      mkdirSync(outside, { recursive: true });
      const outsideFile = put(outside, "config.ts", "outside must survive\n");
      rmSync(join(h.vendor, "generated"), { recursive: true });
      symlinkSync(outside, join(h.vendor, "generated"), "dir");

      expect(() =>
        refreshFromUnpacked(h.vendor, h.upstream, { force: true }),
      ).toThrowError(/symlink|outside/);
      expect(readFileSync(outsideFile, "utf8")).toBe("outside must survive\n");
    } finally {
      h.cleanup();
    }
  });

  it("applyRefresh re-checks a planned delete through a symlinked parent", () => {
    const h = fixture();
    try {
      const outside = join(h.root, "outside-delete");
      mkdirSync(outside, { recursive: true });
      const outsideFile = put(
        outside,
        "obsolete.ts",
        "outside delete sentinel\n",
      );
      rmSync(join(h.vendor, "generated"), { recursive: true });
      symlinkSync(outside, join(h.vendor, "generated"), "dir");

      expect(() =>
        applyRefresh(h.vendor, h.upstream, {
          writes: [],
          deletes: ["generated/obsolete.ts"],
          conflicts: [],
          unchanged: 0,
        }),
      ).toThrowError(/symlink|outside/);
      expect(readFileSync(outsideFile, "utf8")).toBe(
        "outside delete sentinel\n",
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("tarball + integrity", () => {
  it("unpackTarball handles the npm package/ layout", () => {
    const root = mktmp();
    try {
      const stage = join(root, "stage");
      put(stage, "package/package.json", '{"name":"x","version":"9.9.9"}');
      put(stage, "package/index.ts", "// hi\n");
      const tgz = join(root, "p.tgz");
      execFileSync("tar", ["czf", tgz, "-C", stage, "package"]);
      const pkgRoot = unpackTarball(tgz, join(root, "out"));
      expect(readFileSync(join(pkgRoot, "index.ts"), "utf8")).toBe("// hi\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifyIntegrity accepts the real sha512 and rejects a mismatch", () => {
    const root = mktmp();
    try {
      const f = put(root, "p.tgz", "payload");
      const b64 = createHash("sha512").update("payload").digest("base64");
      expect(verifyIntegrity(f, `sha512-${b64}`)).toBe(true);
      expect(() => verifyIntegrity(f, `sha512-${"x".repeat(80)}`)).toThrowError(
        /integrity mismatch/,
      );
      expect(() => verifyIntegrity(f, "md5-nope")).toThrowError(
        /unsupported integrity/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sha256File agrees with the crypto one-liner", () => {
    const root = mktmp();
    try {
      const f = put(root, "a.txt", "hello");
      expect(sha256File(f)).toBe(sha256("hello"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---- path-traversal guards (security review hardening) ----------------------
// Manifest KEYS are joined onto the vendor dir for reads AND (--force)
// deletes, and tarball members are unpacked by name — both inputs must refuse
// anything that could touch paths outside the intended root. Reviewer repros:
// a crafted manifest key `../../.../authorized_keys` deleted a file OUTSIDE
// vendor/plannotator; a symlink member in a (registry-signed) tarball imported
// foreign file contents into the vendor tree via listFiles/cpSync.

/**
 * Build a deterministic gzipped USTAR archive from member specs
 * ({name, body?, type? ("0"|"2"|"1"|"5"), linkname?, mode?}). Hand-built on
 * purpose: GNU tar normalizes/refuses "../"-prefixed names at STORE time, so
 * adversarial fixtures need a way to embed EXACT member names and types.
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

describe("manifest key path-traversal guards", () => {
  const H = "a".repeat(64);
  /** @param {string} k @param {boolean} [star] */
  const line = (k, star = false) => `${H} ${star ? "*" : " "}${k}\n`;

  it("parseManifest rejects absolute, ..-segment and outside-vendor keys", () => {
    const base = "/repo/vendor/plannotator";
    // always rejected, even without a base dir:
    expect(() => parseManifest(line("../../etc/passwd"))).toThrowError(
      /unsafe manifest key/,
    );
    expect(() =>
      parseManifest(line("/home/dev/.ssh/authorized_keys")),
    ).toThrowError(/unsafe manifest key/);
    expect(() => parseManifest(line("ok/../../../escape"))).toThrowError(
      /unsafe manifest key/,
    );
    // star form (sha256sum -b) gets the same guard:
    expect(() => parseManifest(line("../e", true))).toThrowError(
      /unsafe manifest key/,
    );
    // containment belt when the vendor dir is known ("." resolves to the
    // base itself -> not a file inside it):
    expect(() => parseManifest(line("."), base)).toThrowError(
      /unsafe manifest key/,
    );
    // legitimate keys parse fine, with and without a base dir:
    expect(parseManifest(line("index.ts"), base)).toEqual(
      new Map([["index.ts", H]]),
    );
    expect(parseManifest(line("generated/config.ts"))).toEqual(
      new Map([["generated/config.ts", H]]),
    );
  });

  it("planRefresh refuses a crafted escaping manifest and touches NOTHING outside the vendor tree", () => {
    const h = fixture();
    try {
      // The exploit shape: a manifest key pointing at "authorized_keys"
      // OUTSIDE vendor/ whose recorded hash matches the real file, so the
      // plain (non-force) delete branch plans its rm.
      const outside = join(h.root, "authorized_keys");
      writeFileSync(outside, "ssh-rsa AAAAEVIL attacker@evil\n");
      const mp = join(h.vendor, MANIFEST_FILE);
      writeFileSync(
        mp,
        readFileSync(mp, "utf8") + line(`../${"authorized_keys"}`),
      );
      expect(() => planRefresh(h.vendor, h.upstream)).toThrowError(
        /unsafe manifest key/,
      );
      expect(() =>
        planRefresh(h.vendor, h.upstream, { force: true }),
      ).toThrowError(/unsafe manifest key/);
      expect(() =>
        refreshFromUnpacked(h.vendor, h.upstream, { force: true }),
      ).toThrowError(/unsafe manifest key/);
      expect(readFileSync(outside, "utf8")).toContain("EVIL");
      // ...and the vendor tree itself was not modified either:
      expect(readFileSync(join(h.vendor, "index.ts"), "utf8")).toContain(
        "LOCAL EDIT",
      );
    } finally {
      h.cleanup();
    }
  });

  it("applyRefresh re-checks every planned path (belt against hand-built plans)", () => {
    const h = fixture();
    try {
      const outside = join(h.root, "keep.txt");
      writeFileSync(outside, "must survive\n");
      expect(() =>
        applyRefresh(h.vendor, h.upstream, {
          writes: [],
          deletes: [`../keep.txt`],
        }),
      ).toThrowError(/unsafe plan entry/);
      expect(() =>
        applyRefresh(h.vendor, h.upstream, {
          writes: [`../evil-write.txt`],
          deletes: [],
        }),
      ).toThrowError(/unsafe plan entry/);
      expect(existsSync(outside)).toBe(true);
      expect(existsSync(join(h.root, "evil-write.txt"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe("tarball member guards (unpackTarball)", () => {
  const clean = [
    {
      name: "package/package.json",
      body: '{"name":"x","version":"1.0.0"}',
    },
    { name: "package/index.ts", body: "// hi\n" },
  ];

  /** @param {TarMember[]} members @param {Record<string, unknown>} [opts] */
  function unpack(members, opts = {}) {
    const root = mktmp();
    try {
      const tgz = join(root, "p.tgz");
      writeFileSync(tgz, buildTarGz(members));
      const dest = join(root, "out");
      const run = () => unpackTarball(tgz, dest);
      return { root, dest, run, ...opts };
    } finally {
      /* root cleaned by caller */
    }
  }

  it("refuses a symlink member BEFORE extracting anything", () => {
    const { root, dest, run } = unpack([
      ...clean,
      { name: "package/stolen.txt", type: "2", linkname: "/etc/passwd" },
    ]);
    try {
      expect(run).toThrowError(/symlink\/hardlink member/);
      // refused BEFORE extraction: nothing landed in dest at all
      expect(existsSync(join(dest, "package"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a hardlink member", () => {
    const { root, run } = unpack([
      ...clean,
      { name: "package/hard.txt", type: "1", linkname: "package/index.ts" },
    ]);
    try {
      expect(run).toThrowError(/symlink\/hardlink member/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a ".."-traversing member and writes nothing outside dest', () => {
    const { root, run } = unpack([
      ...clean,
      { name: "../ESCAPED.txt", body: "escaped\n" },
    ]);
    try {
      expect(run).toThrowError(/absolute or "\.\."-traversing member/);
      expect(existsSync(join(root, "ESCAPED.txt"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an absolute member", () => {
    const { root, run } = unpack([
      ...clean,
      { name: "/tmp/abs-victim.txt", body: "x\n" },
    ]);
    try {
      expect(run).toThrowError(/absolute or "\.\."-traversing member/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("post-extraction belt: assertNoSymlinks aborts on a dangling link too", () => {
    const root = mktmp();
    try {
      put(root, "tree/package.json", "{}");
      expect(() => assertNoSymlinks(join(root, "tree"))).not.toThrow();
      symlinkSync(join(root, "nowhere"), join(root, "tree", "link"));
      expect(() => assertNoSymlinks(join(root, "tree"))).toThrowError(
        /contains a symlink/,
      );
      expect(lstatSync(join(root, "tree", "link")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a clean npm-style tarball still unpacks (guard is not always-refuse)", () => {
    const { root, dest, run } = unpack(clean);
    try {
      const pkgRoot = run();
      expect(readFileSync(join(pkgRoot, "index.ts"), "utf8")).toBe("// hi\n");
      expect(existsSync(dest)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
