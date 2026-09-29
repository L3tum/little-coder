/**
 * Tests for webui-dir-policy.mjs (spawn whitelist / dir allowlist,
 * requirement 4) — moved verbatim from the former monolithic
 * webui-state.test.ts (the split; behavior unchanged).
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { expandHome, isAllowedDir } from "./webui-state.mjs";
import {
  installWebUiStateTestHooks,
  mkTmp,
} from "./webui-state-test-helpers.ts";

installWebUiStateTestHooks();

describe("expandHome / isAllowedDir (spawn whitelist)", () => {
  it("expands ~ and ~/x; leaves absolute paths; resolves relatives", () => {
    expect(expandHome("~")).toBe(homedir());
    expect(expandHome("~/x/y")).toBe(join(homedir(), "x/y"));
    expect(expandHome("/abs/path")).toBe("/abs/path");
    expect(expandHome("")).toBe("");
    expect(expandHome("   ")).toBe("");
    expect(expandHome("rel/dir").endsWith("rel" + sep + "dir")).toBe(true);
  });

  it("allows exact and subpath matches, blocks sibling-prefix and outside", () => {
    const root = mkTmp("allow");
    const allowed = join(root, "a");
    const outside = join(root, "b");
    const sibling = join(root, "a-evil");
    const sub = join(allowed, "sub");
    mkdirSync(allowed);
    mkdirSync(outside);
    mkdirSync(sibling);
    mkdirSync(sub);

    expect(isAllowedDir(allowed, [allowed])).toBe(true);
    expect(isAllowedDir(sub, [allowed])).toBe(true);
    expect(isAllowedDir(sibling, [allowed])).toBe(false);
    expect(isAllowedDir(outside, [allowed])).toBe(false);
    expect(isAllowedDir(join(root, "nope"), [allowed])).toBe(false);
    expect(isAllowedDir(allowed, [])).toBe(false);
    expect(isAllowedDir("", [allowed])).toBe(false);
  });

  it("allows subpaths when the allowed dir is / (root)", () => {
    // Allowing / must allow every real subpath, not just / itself.
    expect(isAllowedDir("/home", ["/"])).toBe(true);
    expect(isAllowedDir("/etc", ["/"])).toBe(true);
  });

  it("rejects a nonexistent path (fail closed)", () => {
    expect(isAllowedDir("/nonexistent/little-coder-test-dir", ["/"])).toBe(
      false,
    );
  });

  it("rejects a path NOT under an allowed dir", () => {
    const root = mkTmp("outside");
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    const notUnder = join(root, "other");
    mkdirSync(notUnder);
    expect(isAllowedDir(notUnder, [allowed])).toBe(false);
  });

  it("expands ~ in both candidate and allowlist entries", () => {
    expect(isAllowedDir(homedir(), ["~"])).toBe(true);
    expect(isAllowedDir(join(homedir(), ".pi"), ["~"])).toBe(true);
  });

  it("closes the symlink escape (realpath on both sides)", () => {
    const root = mkTmp("sym");
    const allowed = join(root, "a");
    const outside = join(root, "b");
    const link = join(allowed, "link");
    mkdirSync(allowed);
    mkdirSync(outside);
    symlinkSync(outside, link);
    // Candidate INSIDE allowed via a symlink that targets outside → refuse.
    expect(isAllowedDir(link, [allowed])).toBe(false);
    // Candidate inside allowed via a symlink targeting inside → allow.
    const innerTarget = join(allowed, "real");
    const innerSub = join(innerTarget, "x");
    const innerLink = join(allowed, "inlink");
    mkdirSync(innerSub, { recursive: true });
    symlinkSync(innerTarget, innerLink);
    expect(isAllowedDir(join(innerLink, "x"), [allowed])).toBe(true);
    // Allowlist entry that is itself a symlink is resolved too.
    const linkAsAllow = join(root, "alink");
    symlinkSync(outside, linkAsAllow);
    expect(isAllowedDir(outside, [linkAsAllow])).toBe(true);
    expect(isAllowedDir(allowed, [linkAsAllow])).toBe(false);
  });
});
