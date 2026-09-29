import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPostinstallPatches } from "./patch-extension-notifications.mjs";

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

const fakeStub = {
  name: "tsc stub: fake provider (missing types)",
  path: ["node_modules", "fake-pkg", "file.js"],
  content: "export const fake = {} as any;\n",
};

describe("applyPostinstallPatches failure handling", () => {
  it("returns ok=false with the patch name when oldText is missing", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const UNRELATED = true;\n");

    const result = applyPostinstallPatches(root, [fakePatch], []);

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

  it("returns ok=true and rewrites the file when oldText matches", () => {
    const root = makeTempRoot("const OLD = 1;\n");

    const result = applyPostinstallPatches(root, [fakePatch], []);

    expect(result.ok).toBe(true);
    expect(result.failed).toHaveLength(0);
    expect(
      readFileSync(join(root, "node_modules", "fake-pkg", "file.js"), "utf8"),
    ).toBe("const NEW = 2;\n");
  });
});

describe("applyPostinstallPatches transparency warnings", () => {
  it("warns explicitly when a file stub replaces a provider file", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = makeTempRoot("const ORIGINAL = 1;\n");

    const result = applyPostinstallPatches(root, [], [fakeStub]);

    expect(result.ok).toBe(true);
    expect(
      readFileSync(join(root, "node_modules", "fake-pkg", "file.js"), "utf8"),
    ).toBe("export const fake = {} as any;\n");
    // The stub replacement must name the stubbed file and why it was stubbed.
    const warnOutput = warnSpy.mock.calls
      .map((args: unknown[]) => args.join(" "))
      .join("\n");
    expect(warnOutput).toContain("stubbed node_modules/fake-pkg/file.js");
    expect(warnOutput).toContain(
      "provider file disabled/stubbed by little-coder postinstall",
    );
    expect(warnOutput).toContain(fakeStub.name);
  });

  it("warns explicitly when a text patch's expected pattern is missing", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Suppress the FATAL/error lines the script prints on patch failure.
    const _errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = makeTempRoot("const UNRELATED = true;\n");

    const result = applyPostinstallPatches(root, [fakePatch], []);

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
