import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyPostinstallPatches,
  recordPatchStatus,
  // @ts-expect-error -- untyped JavaScript test fixture
} from "./patch-node-modules.mjs";

const tempRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempRoot(fileContent: string): string {
  const root = mkdtempSync(join(tmpdir(), "lc-postinstall-test-"));
  tempRoots.push(root);
  const fileDir = join(root, "node_modules", "fake-pkg");
  mkdirSync(fileDir, { recursive: true });
  writeFileSync(join(fileDir, "file.js"), fileContent);
  return root;
}

const fakePatch = {
  name: "fake pkg marker",
  path: ["node_modules", "fake-pkg", "file.js"],
  oldText: "const OLD = 1;",
  newText: "const NEW = 2;",
};

describe("applyPostinstallPatches failure handling", () => {
  it("returns ok=false with the patch name when oldText is missing", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const UNRELATED = true;\n");

    const result = applyPostinstallPatches(root, [fakePatch]);

    expect(result.ok).toBe(false);
    expect(result.failed.map((f: { name: string }) => f.name)).toContain(
      "fake pkg marker",
    );
    // The file must not have been modified.
    expect(
      readFileSync(join(root, "node_modules", "fake-pkg", "file.js"), "utf8"),
    ).toBe("const UNRELATED = true;\n");
    // The loud error block names the failed patch.
    const stderrOutput = errorSpy.mock.calls
      .map((args: unknown[]) => args.join(" "))
      .join("\n");
    expect(stderrOutput).toContain("FATAL");
    expect(stderrOutput).toContain("fake pkg marker");
  });

  it("fails when a required target file is missing", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const OLD = 1;\n");
    rmSync(join(root, "node_modules", "fake-pkg", "file.js"));

    const result = applyPostinstallPatches(root, [
      { ...fakePatch, required: true },
    ]);

    expect(result.ok).toBe(false);
    expect(result.entries[0].state).toBe("failed");
    expect(result.summary).toEqual({ failed: 1 });
    expect(errorSpy.mock.calls.flat().join(" ")).toContain(
      "required target file not found",
    );
  });

  it("fails when a required dynamic target cannot be resolved", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const OLD = 1;\n");
    const requiredDynamicPatch = {
      ...fakePatch,
      required: true,
      resolvePath: () => null,
    };

    const result = applyPostinstallPatches(root, [requiredDynamicPatch]);

    expect(result.ok).toBe(false);
    expect(result.entries[0].state).toBe("failed");
    expect(result.failed.map((f: { name: string }) => f.name)).toContain(
      fakePatch.name,
    );
  });

  it("returns ok=true and rewrites the file when oldText matches", () => {
    const root = makeTempRoot("const OLD = 1;\n");

    const result = applyPostinstallPatches(root, [fakePatch]);

    expect(result.ok).toBe(true);
    expect(result.failed).toHaveLength(0);
    expect(
      readFileSync(join(root, "node_modules", "fake-pkg", "file.js"), "utf8"),
    ).toBe("const NEW = 2;\n");
  });

  it("does not patch through a symlinked node_modules package directory", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const OLD = 1;\n");
    const outside = mkdtempSync(join(tmpdir(), "lc-postinstall-outside-"));
    tempRoots.push(outside);
    const outsideFile = join(outside, "file.js");
    writeFileSync(outsideFile, "const OLD = 1;\n");
    const packageDir = join(root, "node_modules", "fake-pkg");
    rmSync(packageDir, { recursive: true });
    symlinkSync(outside, packageDir, "dir");

    const result = applyPostinstallPatches(root, [fakePatch]);

    expect(result.ok).toBe(false);
    expect(result.failed.map((f: { name: string }) => f.name)).toContain(
      fakePatch.name,
    );
    expect(readFileSync(outsideFile, "utf8")).toBe("const OLD = 1;\n");
  });

  it("does not overwrite an outside file through a symlinked patch target", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const OLD = 1;\n");
    const outside = mkdtempSync(join(tmpdir(), "lc-postinstall-target-"));
    tempRoots.push(outside);
    const outsideFile = join(outside, "outside.js");
    writeFileSync(outsideFile, "const OLD = 1;\n");
    const target = join(root, "node_modules", "fake-pkg", "file.js");
    rmSync(target);
    symlinkSync(outsideFile, target);

    const result = applyPostinstallPatches(root, [fakePatch]);

    expect(result.ok).toBe(false);
    expect(readFileSync(outsideFile, "utf8")).toBe("const OLD = 1;\n");
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
  });
});

describe("applyPostinstallPatches transparency warnings", () => {
  it("warns explicitly when a text patch's expected pattern is missing", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Suppress the FATAL/error lines the script prints on patch failure.
    const _errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const UNRELATED = true;\n");

    const result = applyPostinstallPatches(root, [fakePatch]);

    expect(result.ok).toBe(false);
    // The missed pattern must be warned explicitly, naming the file.
    const warnOutput = warnSpy.mock.calls
      .map((args: unknown[]) => args.join(" "))
      .join("\n");
    expect(warnOutput).toContain(
      "patch skipped: pattern not found in node_modules/fake-pkg/file.js",
    );
    expect(warnOutput).toContain("upstream may have changed; verify behavior");
    expect(warnOutput).toContain("fake pkg marker");
  });
});

describe("patch status recording (the applied/skipped set visible AFTER install)", () => {
  const resolveNullPatch = {
    name: "unresolvable dynamic target",
    resolvePath: () => null,
  };

  it("records every patch's final state in entries + summary", () => {
    const root = makeTempRoot("const OLD = 1;\n");
    const result = applyPostinstallPatches(root, [fakePatch, resolveNullPatch]);
    const states = Object.fromEntries(
      result.entries.map((e: { name: string; state: string }) => [
        e.name,
        e.state,
      ]),
    );
    expect(states["fake pkg marker"]).toBe("applied");
    expect(states["unresolvable dynamic target"]).toBe("skipped-target");
    expect(result.summary).toEqual({ applied: 1, "skipped-target": 1 });
  });

  it("re-run classifies an already-applied patch as no-op", () => {
    const root = makeTempRoot("const OLD = 1;\n");
    applyPostinstallPatches(root, [fakePatch]);
    const result = applyPostinstallPatches(root, [fakePatch]);
    expect(result.entries[0].state).toBe("no-op");
    expect(result.summary).toEqual({ "no-op": 1 });
  });

  it("recordPatchStatus writes the status file into the agent dir", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const agentDir = mkdtempSync(join(tmpdir(), "lc-patch-status-agent-"));
    tempRoots.push(agentDir);
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const root = makeTempRoot("const OLD = 1;\n");
      const result = applyPostinstallPatches(root, [fakePatch]);
      const file = recordPatchStatus(result, root);
      expect(file).toBe(join(agentDir, "little-coder-patch-status.json"));
      const status = JSON.parse(readFileSync(file!, "utf8"));
      expect(status.version).toBe(1);
      expect(status.ok).toBe(true);
      expect(status.summary).toEqual({ applied: 1 });
      expect(status.patches.map((p: { name: string }) => p.name)).toContain(
        "fake pkg marker",
      );
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });

  it("recordPatchStatus never replaces an unrelated file through a status symlink", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = makeTempRoot("const OLD = 1;\n");
    const result = applyPostinstallPatches(root, [fakePatch]);
    const agentDir = mkdtempSync(join(tmpdir(), "lc-patch-status-agent-"));
    tempRoots.push(agentDir);
    const outside = mkdtempSync(join(tmpdir(), "lc-patch-status-outside-"));
    tempRoots.push(outside);
    const unrelated = join(outside, "unrelated.json");
    writeFileSync(unrelated, "do not replace\n");
    const statusPath = join(agentDir, "little-coder-patch-status.json");
    symlinkSync(unrelated, statusPath);
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      expect(recordPatchStatus(result, root)).toBeNull();
      expect(readFileSync(unrelated, "utf8")).toBe("do not replace\n");
      expect(lstatSync(statusPath).isSymbolicLink()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });

  it("recordPatchStatus is best-effort: an unmkdirable agent dir never throws", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A regular FILE where the agent dir's parent would have to be created:
    // recursive mkdirSync fails fast with ENOTDIR (a /proc-style path can
    // BLOCK on some kernels/containers, so never use one in tests).
    const base = mkdtempSync(join(tmpdir(), "lc-patch-status-readonly-"));
    tempRoots.push(base);
    const blockerFile = join(base, "blocker");
    writeFileSync(blockerFile, "i am a file");
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(blockerFile, "agent-dir");
    try {
      const root = makeTempRoot("const OLD = 1;\n");
      const result = applyPostinstallPatches(root, [fakePatch]);
      const file = recordPatchStatus(result, root);
      expect(file).toBeNull();
      const warnOutput = warnSpy.mock.calls
        .map((args: unknown[]) => args.join(" "))
        .join("\n");
      expect(warnOutput).toContain("could not record patch status");
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
});
