import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./path-expansion.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./path-expansion.ts")>();
  return {
    ...actual,
    cloneShellVariables: vi.fn(actual.cloneShellVariables),
  };
});

vi.mock("../_shared/security-policy.mjs", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../_shared/security-policy.mjs")>();
  return {
    ...actual,
    canonicalizePath: vi.fn(actual.canonicalizePath),
  };
});

import { canonicalizePath } from "../_shared/security-policy.mjs";
import { cloneShellVariables } from "./path-expansion.ts";
import { CLASSIC_GATE_POLICIES, evaluateBashGated } from "./policy.ts";
import {
  createWorkspaceDecisionContext,
  isWithinWorkspace,
  resolveWorkspacePath,
} from "./workspace.ts";

const WS = "/home/testuser/proj";
const previousHome = process.env.HOME;
const previousSkills = process.env.LITTLE_CODER_USER_SKILLS_DIR;

beforeEach(() => {
  process.env.HOME = "/home/testuser";
  delete process.env.LITTLE_CODER_USER_SKILLS_DIR;
  vi.mocked(cloneShellVariables).mockClear();
  vi.mocked(canonicalizePath).mockClear();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousSkills === undefined)
    delete process.env.LITTLE_CODER_USER_SKILLS_DIR;
  else process.env.LITTLE_CODER_USER_SKILLS_DIR = previousSkills;
});

describe("permission-gate performance regressions", () => {
  it("does not clone the accumulated variable map for sequential assignments", () => {
    const assignments = Array.from(
      { length: 243 },
      (_, index) => `V${index}=x`,
    );
    for (const separator of [";", "&&"] as const) {
      vi.mocked(cloneShellVariables).mockClear();
      const command = `${assignments.join(separator)}${separator} cat $V242`;

      const decision = evaluateBashGated(
        command,
        undefined,
        CLASSIC_GATE_POLICIES,
        WS,
      );

      expect(decision.kind).toBe("allow");
      // One invocation-owned map is enough for either pure chain. In
      // particular, there is no clone for each assignment segment.
      expect(vi.mocked(cloneShellVariables)).toHaveBeenCalledTimes(1);
    }
  });

  it("preserves __proto__ assignments and conditional/pipeline isolation", () => {
    expect(
      evaluateBashGated(
        "__proto__=src; cat $__proto__/README.md",
        undefined,
        CLASSIC_GATE_POLICIES,
        WS,
      ).kind,
    ).toBe("allow");
    expect(
      evaluateBashGated(
        "V=src | cat $V/README.md",
        undefined,
        CLASSIC_GATE_POLICIES,
        WS,
      ).kind,
    ).not.toBe("allow");
    expect(
      evaluateBashGated(
        "false && V=src; cat $V/README.md",
        undefined,
        CLASSIC_GATE_POLICIES,
        WS,
      ).kind,
    ).not.toBe("allow");
  });

  it("fails closed when repeated references overflow the whole decision budget", () => {
    // Each individual segment is below the old per-segment 64 KiB cap. The
    // accumulated expansion is not: 243 segments each append 900 characters.
    const initial = "x".repeat(300);
    const segments = [`A=${initial}`];
    for (let index = 0; index < 243; index++) segments.push(`B${index}=$A$A$A`);
    const command = `${segments.join(";")}; cat $B242`;

    let decision: ReturnType<typeof evaluateBashGated> | undefined;
    expect(() => {
      decision = evaluateBashGated(command, undefined, undefined, WS);
    }).not.toThrow();
    expect(decision?.kind).toBe("ask");
  });

  it("charges append-assignment state copies to the decision budget", () => {
    const name = "PG_PERF_APPEND";
    const previous = process.env[name];
    process.env[name] = "x".repeat(65_000);
    try {
      const command = Array.from({ length: 243 }, () => `${name}+=x`).join(";");
      let decision: ReturnType<typeof evaluateBashGated> | undefined;
      expect(() => {
        decision = evaluateBashGated(command, undefined, undefined, WS);
      }).not.toThrow();
      expect(decision?.kind).toBe("ask");
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it("bounds the review's 243-character repeated-reference chain", () => {
    // 121 two-character references plus one literal character = 243 chars.
    const chain = `${"$A".repeat(121)}x`;
    expect(chain).toHaveLength(243);
    const command = `A=${"x".repeat(600)}; B=${chain}; cat $B`;

    let decision: ReturnType<typeof evaluateBashGated> | undefined;
    expect(() => {
      decision = evaluateBashGated(command, undefined, undefined, WS);
    }).not.toThrow();
    expect(decision?.kind).toBe("ask");
  });

  it("does not reuse symlink results across decisions and keeps link/.. failures closed", () => {
    const root = mkdtempSync(join(tmpdir(), "pg-performance-cache-"));
    const ws = join(root, "ws");
    const outside = join(root, "outside");
    const inside = join(ws, "inside");
    mkdirSync(ws);
    mkdirSync(outside);
    mkdirSync(inside);
    const link = join(ws, "link");
    try {
      symlinkSync(outside, link);
      const firstContext = createWorkspaceDecisionContext();
      const first = resolveWorkspacePath("link/new.txt", ws, firstContext);
      expect(isWithinWorkspace(ws, first, firstContext)).toBe(false);

      rmSync(link);
      symlinkSync(inside, link);
      const secondContext = createWorkspaceDecisionContext();
      const second = resolveWorkspacePath("link/new.txt", ws, secondContext);
      expect(isWithinWorkspace(ws, second, secondContext)).toBe(true);

      symlinkSync("loop", join(ws, "loop"));
      const failureContext = createWorkspaceDecisionContext();
      const raw = `${ws}/loop/../outside/new.txt`;
      const fallback = resolveWorkspacePath(raw, ws, failureContext);
      expect(isWithinWorkspace(ws, fallback, failureContext)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("canonicalizes a repeated target/root once per decision, never across decisions", () => {
    const canonicalize = vi.mocked(canonicalizePath);
    const callsFor = (rawPath: string) =>
      canonicalize.mock.calls.filter((call) => call[1] === rawPath).length;

    const first = evaluateBashGated(
      "cat README.md README.md",
      undefined,
      undefined,
      WS,
    );
    expect(first.kind).toBe("allow");
    expect(callsFor("README.md")).toBe(1);
    expect(callsFor(WS)).toBe(1);
    const firstDecisionCalls = canonicalize.mock.calls.length;

    const second = evaluateBashGated(
      "cat README.md README.md",
      undefined,
      undefined,
      WS,
    );
    expect(second.kind).toBe("allow");
    // A new top-level decision must not reuse the first decision's entries.
    expect(callsFor("README.md")).toBe(2);
    expect(callsFor(WS)).toBe(2);
    expect(canonicalize.mock.calls.length).toBeGreaterThan(firstDecisionCalls);

    // An absolute raw spelling with a dot component must also be reused when
    // the boundary helpers canonicalize it from process.cwd().
    canonicalize.mockClear();
    const absolute = `${WS}/./README.md`;
    const absoluteDecision = evaluateBashGated(
      `cat ${absolute} ${absolute}`,
      undefined,
      undefined,
      WS,
    );
    expect(absoluteDecision.kind).toBe("allow");
    expect(callsFor(absolute)).toBe(1);
  });
});
