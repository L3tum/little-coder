import { describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  MANIFEST_FILE,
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

function put(dir, rel, content) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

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
