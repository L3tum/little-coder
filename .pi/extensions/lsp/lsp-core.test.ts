// Unit tests for the `forgetClosedFile` helper in lsp-core.ts: closing a
// file must drop BOTH the openFiles entry and the cached diagnostics entry
// (previously closeFile only deleted openFiles, so diagnostics for closed
// files accumulated for the client's lifetime).
import { describe, expect, it } from "vitest";
import { forgetClosedFile } from "./lsp-core.ts";

const A = "/tmp/fake/a.ts";
const B = "/tmp/fake/b.ts";

function fakeClient(paths: string[]) {
  return {
    openFiles: new Map(
      paths.map((p) => [
        p,
        { version: 1, lastAccess: Date.now() } as const,
      ]),
    ),
    diagnostics: new Map(
      paths.map((p) => [
        p,
        [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 5 },
            },
            severity: 1,
            message: "fake diagnostic",
          },
        ],
      ]),
    ),
  };
}

describe("forgetClosedFile", () => {
  it("removes both openFiles and diagnostics entries for a known path", () => {
    const client = fakeClient([A, B]);
    forgetClosedFile(client, A);
    expect(client.openFiles.has(A)).toBe(false);
    expect(client.diagnostics.has(A)).toBe(false);
    // Sibling entries are untouched.
    expect(client.openFiles.has(B)).toBe(true);
    expect(client.diagnostics.has(B)).toBe(true);
  });

  it("is a no-op for an unknown path", () => {
    const client = fakeClient([A]);
    forgetClosedFile(client, "/tmp/fake/does-not-exist.ts");
    expect(client.openFiles.has(A)).toBe(true);
    expect(client.diagnostics.has(A)).toBe(true);
    expect(client.openFiles.size).toBe(1);
    expect(client.diagnostics.size).toBe(1);
  });

  it("is safe on an empty client", () => {
    const client = fakeClient([]);
    forgetClosedFile(client, A);
    expect(client.openFiles.size).toBe(0);
    expect(client.diagnostics.size).toBe(0);
  });

  it("is idempotent when called twice for the same path", () => {
    const client = fakeClient([A]);
    forgetClosedFile(client, A);
    forgetClosedFile(client, A);
    expect(client.openFiles.size).toBe(0);
    expect(client.diagnostics.size).toBe(0);
  });
});
