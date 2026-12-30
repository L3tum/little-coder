/**
 * Tests for webui-password.mjs (password credential-record validation +
 * (cached) readers) — moved verbatim from the former monolithic
 * webui-state.test.ts (the split; behavior unchanged).
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync } from "node:fs";
import {
  isCredentialRecord,
  readWebUiPasswordHash,
  readWebUiPasswordHashCached,
} from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  writeRaw,
  settingsPath,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

describe("readWebUiPasswordHash", () => {
  function writePasswordSetting(v: unknown): void {
    writeRaw(
      settingsPath(),
      JSON.stringify({ little_coder: { web_ui_password_hash: v } }),
    );
  }

  it("is null when the settings file is missing", () => {
    expect(readWebUiPasswordHash()).toBeNull();
  });

  it("distinguishes corrupt settings from a missing password", () => {
    writeRaw(settingsPath(), "{not json");
    expect(readWebUiPasswordHash()).toBeUndefined();
    expect(readWebUiPasswordHashCached()).toBeUndefined();

    // Unknown state is not memoized: repairing the document immediately
    // restores the legitimate passwordless state.
    writeRaw(settingsPath(), JSON.stringify({ little_coder: {} }));
    expect(readWebUiPasswordHashCached()).toBeNull();

    writeRaw(settingsPath(), JSON.stringify({ little_coder: [] }));
    expect(readWebUiPasswordHash()).toBeUndefined();
    expect(readWebUiPasswordHashCached()).toBeUndefined();
  });

  it("does not reuse a missing-file cache entry for a dangling settings symlink", () => {
    expect(readWebUiPasswordHashCached()).toBeNull();
    symlinkSync("missing-target", settingsPath());
    expect(readWebUiPasswordHashCached()).toBeUndefined();
  });

  it("treats an unreadable settings path as unknown, not passwordless", () => {
    // A directory at settings.json is unreadable as a JSON document on the
    // supported Linux test platform; it is not a missing settings file.
    mkdirSync(settingsPath());
    expect(readWebUiPasswordHash()).toBeUndefined();
    expect(readWebUiPasswordHashCached()).toBeUndefined();
  });

  it("returns invalid stored values AS-IS (the server owns validation + fail-closed)", () => {
    for (const bad of [
      "", // empty string
      "abc", // too short
      "g".repeat(64), // not hex
      createHash("sha256").update("x").digest("hex").toUpperCase(), // wrong case
      42, // non-string (present-but-garbage must NOT read as absent)
      1234, // non-string
      { hex: "abc" }, // wrong shape
    ]) {
      writePasswordSetting(bad);
      // A malformed stored value is NOT treated as "no password set": the
      // reader passes it through raw and the server's readPasswordHash
      // fails CLOSED. (round-6: normalizing invalid → null here made the
      // fail-closed contract dead code in production.)
      expect(readWebUiPasswordHash(), JSON.stringify(bad)).toStrictEqual(bad);
    }
    // A key present with an explicit null value still reads as unset.
    writePasswordSetting(null);
    expect(readWebUiPasswordHash()).toBeNull();
  });

  it("returns the 64-hex value when it is a valid sha256 hex string", () => {
    const hash = createHash("sha256").update("s3cret-9x").digest("hex");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    writePasswordSetting(hash);
    expect(readWebUiPasswordHash()).toBe(hash);
    // A valid hash alongside other namespace keys still reads back.
    writeRaw(
      settingsPath(),
      JSON.stringify({
        little_coder: { web_ui: true, web_ui_password_hash: hash },
      }),
    );
    expect(readWebUiPasswordHash()).toBe(hash);
  });
});

describe("isCredentialRecord (shared v2 credential-record validator)", () => {
  const SALT = "ab".repeat(32); // 64-hex (32-byte) salt
  const HASH = "cd".repeat(32); // 64-hex (32-byte) hash
  it("accepts a well-formed v2 record", () => {
    expect(
      isCredentialRecord({ v: 2, salt: SALT, iter: 100_000, hash: HASH }),
    ).toBe(true);
  });
  it("rejects a legacy bare-hex sha256 (non-object)", () => {
    expect(isCredentialRecord(HASH)).toBe(false);
  });
  it("rejects a wrong salt length / wrong v / non-integer or 0 iter / non-object iter", () => {
    expect(
      isCredentialRecord({ v: 2, salt: "ab".repeat(16), iter: 1, hash: HASH }),
    ).toBe(false); // 32-hex salt
    expect(isCredentialRecord({ v: 1, salt: SALT, iter: 1, hash: HASH })).toBe(
      false,
    ); // wrong v
    expect(isCredentialRecord({ v: 2, salt: SALT, iter: 0, hash: HASH })).toBe(
      false,
    ); // iter 0 (not a positive iteration count)
    expect(
      isCredentialRecord({ v: 2, salt: SALT, iter: 1.5, hash: HASH }),
    ).toBe(false); // non-integer iter
    expect(
      isCredentialRecord({ v: 2, salt: SALT, iter: "1", hash: HASH }),
    ).toBe(false); // non-number iter
    expect(
      isCredentialRecord({
        v: 2,
        salt: SALT,
        iter: 1,
        hash: HASH.slice(0, 63),
      }),
    ).toBe(false); // 63-hex hash
  });
  it("rejects non-objects (null, array, string)", () => {
    expect(isCredentialRecord(null)).toBe(false);
    expect(isCredentialRecord([2, SALT, 1, HASH])).toBe(false);
    expect(isCredentialRecord("{} ")).toBe(false);
  });
});
