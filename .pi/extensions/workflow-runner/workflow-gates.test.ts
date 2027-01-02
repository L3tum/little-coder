/**
 * Unit tests for the untrusted-project trust POLICY layer in
 * workflow-gates.ts — the fail-closed rules the review flagged as
 * untested (M2):
 *
 *   - projectWorkflowsTrusted FAILS CLOSED when the settings read throws
 *     (a broken settings file must not unlock project workflows);
 *   - resolveWorkflowSettings falls back to the workflow-def DEFAULTS on
 *     the same read failure, and coerces STRING settings values
 *     (asPositiveInt) from a TRUSTED project's project scope;
 *   - workflowGateRefusal: null when allowed, the EXACT one-wording-per-
 *     action refusal string when refused, and a RETHROW of non-trust
 *     errors (never swallowed into a refusal message);
 *   - canWorkflowAction's untrusted matrix, including the "run" rule that
 *     resolves project → global → bundled scope (with malformed fallthrough).
 *
 * Fixture conventions copied from index.test.ts: a throwaway
 * PI_CODING_AGENT_DIR whose trust.json marks canonicalRepoKey(fixturesRoot)
 * trusted (the ancestor walk grants it to every per-test project dir under
 * it), a sibling temp tree OUTSIDE that root for untrusted projects,
 * _clearTrustCacheForTests() per test, the single-dir
 * LITTLE_CODER_WORKFLOWS_DIR override where one scope dir suffices, and a
 * temp HOME (os.homedir() honors $HOME) where two DISTINCT scope dirs must
 * be visible.
 *
 * The two vi.mocks below are DELEGATING: every export is forwarded to the
 * real module unless a per-test flag is set, so the real-settings tests in
 * this file run the real readers — no second file needed for mock
 * isolation. The flags are reset in the file-wide beforeEach.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _clearTrustCacheForTests,
  canonicalRepoKey,
} from "../_shared/project-trust.mjs";
import {
  DEFAULT_CODE_NODE_TIMEOUT_MS,
  DEFAULT_MAX_FAN_OUT,
  DEFAULT_MAX_SUBAGENTS_PER_RUN,
} from "../_shared/workflow-def.mjs";
import { newestWorkflowRunMarkerMeta } from "../_shared/delegation-log.js";
import {
  WorkflowTrustError,
  assertWorkflowActionable,
  canWorkflowAction,
  isWorkflowVisible,
  projectWorkflowsTrusted,
  resolveWorkflowSettings,
  runWorkflowByName,
  WORKFLOW_WEB_PREFLIGHT_PREFIX,
  workflowGateRefusal,
} from "./workflow-gates.js";

// Per-test switches for the delegating mocks below (vi.hoisted so the
// factories can read them).
const gatesMockState = vi.hoisted(() => ({
  /** true → resolveLittleCoderSettings throws (settings read failure). */
  settingsFail: false,
  /** true → workflowsDirs throws (a non-trust I/O failure). */
  workflowsDirsFail: false,
  /** how many times the (mocked) settings reader was consulted. */
  settingsCalls: 0,
}));

vi.mock("../_shared/little-coder-settings.mjs", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const resolveLittleCoderSettings = (cwd?: string) => {
    gatesMockState.settingsCalls += 1;
    if (gatesMockState.settingsFail) throw new Error("boom");
    return actual.resolveLittleCoderSettings(cwd);
  };
  return { ...actual, resolveLittleCoderSettings };
});

vi.mock("../_shared/workflow-def.mjs", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const workflowsDirs = (cwd?: string) => {
    if (gatesMockState.workflowsDirsFail) throw new Error("disk on fire");
    return actual.workflowsDirs(cwd);
  };
  return { ...actual, workflowsDirs };
});

// ---------------------------------------------------------------------------
// Hermetic project-trust fixture (file-wide)
// ---------------------------------------------------------------------------
//
// Every TRUSTED fixture cwd in this file lives under `fixturesRoot`, so the
// trust decision that matters is: fixturesRoot → trusted (the ancestor walk
// in project-trust.mjs grants it to every per-test project dir). UNTRUSTED
// fixtures are sibling temp trees under os.tmpdir() — outside fixturesRoot,
// so nothing in the fixture trust.json covers them and the decision fails
// closed to defaultProjectTrust (unset in the fixture agent dir). The trust
// store itself is a throwaway PI_CODING_AGENT_DIR with a fixture-written
// trust.json (canonical keys via canonicalRepoKey, exactly how pi
// canonicalizes trust.json entries) — this file never depends on the
// developer's real ~/.pi/agent/trust.json.

let fixturesRoot: string;
let agentDir: string;
let savedAgentDirEnv: string | undefined;

beforeAll(() => {
  fixturesRoot = mkdtempSync(join(tmpdir(), "lc-wf-gates-fixtures-"));
  agentDir = mkdtempSync(join(tmpdir(), "lc-wf-gates-agent-"));
  savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(
    join(agentDir, "trust.json"),
    JSON.stringify({
      [canonicalRepoKey(fixturesRoot)]: true,
      [canonicalRepoKey(process.cwd())]: true,
    }),
  );
});

afterAll(() => {
  if (savedAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDirEnv;
  rmSync(fixturesRoot, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
});

// project-trust.mjs memoizes the parsed trust map per agent dir — drop it
// per test so any per-test trust.json rewrite is observed; also reset the
// mock flags so no failure mode leaks between tests.
beforeEach(() => {
  _clearTrustCacheForTests();
  gatesMockState.settingsFail = false;
  gatesMockState.workflowsDirsFail = false;
});

/** Write a minimal valid workflow def (the same shape index.test.ts uses). */
function writeWorkflow(
  wfDir: string,
  name: string,
  overrides: Record<string, unknown> = {},
): void {
  const doc = {
    name,
    version: 1,
    args: { msg: { type: "string", required: true } },
    nodes: { a: { type: "code", code: "(ctx) => 1" } },
    edges: [],
    ...overrides,
  };
  writeFileSync(join(wfDir, `${name}.json`), JSON.stringify(doc));
}

/** Seed <dir>/.pi/settings.json with the given little_coder namespace —
 *  the exact shape readLittleCoderScope reads (the per-repo settings file). */
function seedSettings(dir: string, littleCoder: Record<string, unknown>): void {
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(
    join(dir, ".pi", "settings.json"),
    JSON.stringify({ little_coder: littleCoder }),
  );
}

// ---------------------------------------------------------------------------
// projectWorkflowsTrusted — the single fail-closed trust decision
// ---------------------------------------------------------------------------

describe("projectWorkflowsTrusted (fail-closed)", () => {
  let tmp: string;
  let cwd: string; // trusted (under fixturesRoot)
  let untrustedRoot: string;
  let untrustedCwd: string; // sibling temp tree (untrusted)

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-gates-trust-"));
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-gates-untrusted-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
  });

  it("trusts a project under the trusted fixture root", () => {
    expect(projectWorkflowsTrusted(cwd)).toBe(true);
  });

  it("does not trust a project outside the trusted root", () => {
    expect(projectWorkflowsTrusted(untrustedCwd)).toBe(false);
  });

  it("FAILS CLOSED to false when the settings read throws (even for a trusted cwd)", () => {
    gatesMockState.settingsFail = true;
    const before = gatesMockState.settingsCalls;
    expect(projectWorkflowsTrusted(cwd)).toBe(false);
    // The failure path really consulted the (mocked) reader before failing
    // closed — not a stale cache hit or an early exit.
    expect(gatesMockState.settingsCalls).toBe(before + 1);
  });
});

// ---------------------------------------------------------------------------
// resolveWorkflowSettings — settings fallback + string coercion
// ---------------------------------------------------------------------------

describe("resolveWorkflowSettings (fallback + asPositiveInt)", () => {
  let tmp: string;
  let cwd: string; // trusted (under fixturesRoot)
  let untrustedRoot: string;
  let untrustedCwd: string; // sibling temp tree (untrusted)

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-gates-settings-"));
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-gates-untr-set-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
  });

  it("resolves the workflow-def defaults when no scope has little_coder.workflows", () => {
    expect(resolveWorkflowSettings(untrustedCwd)).toEqual({
      maxFanOut: DEFAULT_MAX_FAN_OUT,
      maxSubagentsPerRun: DEFAULT_MAX_SUBAGENTS_PER_RUN,
      codeNodeTimeoutMs: DEFAULT_CODE_NODE_TIMEOUT_MS,
    });
  });

  it("FALLS BACK to the workflow-def defaults when the settings read throws", () => {
    gatesMockState.settingsFail = true;
    expect(resolveWorkflowSettings(cwd)).toEqual({
      maxFanOut: DEFAULT_MAX_FAN_OUT,
      maxSubagentsPerRun: DEFAULT_MAX_SUBAGENTS_PER_RUN,
      codeNodeTimeoutMs: DEFAULT_CODE_NODE_TIMEOUT_MS,
    });
  });

  it("coerces STRING settings values for a TRUSTED project (asPositiveInt string branch)", () => {
    seedSettings(cwd, {
      workflows: {
        maxFanOut: "7",
        maxSubagentsPerRun: "12",
        codeNodeTimeoutMs: "90000",
      },
    });
    expect(resolveWorkflowSettings(cwd)).toEqual({
      maxFanOut: 7,
      maxSubagentsPerRun: 12,
      codeNodeTimeoutMs: 90000,
    });
  });

  it("one unparseable string falls back to its default while the others resolve", () => {
    seedSettings(cwd, {
      workflows: {
        maxFanOut: "abc",
        maxSubagentsPerRun: "12",
        codeNodeTimeoutMs: "90000",
      },
    });
    expect(resolveWorkflowSettings(cwd)).toEqual({
      maxFanOut: DEFAULT_MAX_FAN_OUT,
      maxSubagentsPerRun: 12,
      codeNodeTimeoutMs: 90000,
    });
  });

  it("falls back when a numeric cap truncates below one", () => {
    seedSettings(cwd, { workflows: { maxFanOut: 0.5 } });
    expect(resolveWorkflowSettings(cwd).maxFanOut).toBe(DEFAULT_MAX_FAN_OUT);
  });
});

// ---------------------------------------------------------------------------
// workflowGateRefusal — null / exact refusal string / rethrow
// ---------------------------------------------------------------------------

describe("workflowGateRefusal (null / refusal string / rethrow)", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string; // trusted (under fixturesRoot)
  let untrustedRoot: string;
  let untrustedCwd: string; // sibling temp tree (untrusted)

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-gates-refusal-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-gates-untr-ref-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
    // Single-dir override mode: the dir doubles as the project dir.
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
  });

  it("returns null for every allowed action on a TRUSTED cwd (project scope, project file absent)", () => {
    expect(workflowGateRefusal(cwd, "wf1", "project", "open")).toBeNull();
    expect(workflowGateRefusal(cwd, "wf1", "project", "save")).toBeNull();
    expect(workflowGateRefusal(cwd, "wf1", "project", "duplicate")).toBeNull();
    expect(workflowGateRefusal(cwd, "wf1", "project", "delete")).toBeNull();
    // "run" is keyed off the project file's disk presence — absent here.
    expect(workflowGateRefusal(cwd, "wf1", "run")).toBeNull();
  });

  it("returns null for global-scope open/delete on an UNTRUSTED cwd (project file absent)", () => {
    expect(
      workflowGateRefusal(untrustedCwd, "wf1", "global", "open"),
    ).toBeNull();
    expect(
      workflowGateRefusal(untrustedCwd, "wf1", "global", "delete"),
    ).toBeNull();
  });

  it("returns the exact refusal for a refused open (untrusted, project scope)", () => {
    expect(workflowGateRefusal(untrustedCwd, "wf1", "project", "open")).toBe(
      `Workflow "wf1" is project-scoped and this project is not trusted — trust the project (/trust) to open project workflows.`,
    );
  });

  it("returns the exact refusal for save/duplicate (untrusted, project scope)", () => {
    const msg =
      "cannot save — this project is not trusted (project workflows are fail-closed)";
    expect(workflowGateRefusal(untrustedCwd, "wf1", "project", "save")).toBe(
      msg,
    );
    expect(
      workflowGateRefusal(untrustedCwd, "wf1", "project", "duplicate"),
    ).toBe(msg);
  });

  it("returns the exact refusal for delete (untrusted, project scope)", () => {
    expect(workflowGateRefusal(untrustedCwd, "wf1", "project", "delete")).toBe(
      "cannot delete — this project is not trusted (project workflows are fail-closed)",
    );
  });

  it("returns the exact run refusal when the project file EXISTS on disk", () => {
    writeWorkflow(wfDir, "wf1");
    expect(workflowGateRefusal(untrustedCwd, "wf1", "run")).toBe(
      `Workflow "wf1" is project-scoped and this project is not trusted — trust the project (/trust) to run project workflows.`,
    );
  });

  it("RETHROWS a non-trust error instead of returning a refusal string", () => {
    gatesMockState.workflowsDirsFail = true;
    expect(() => workflowGateRefusal(untrustedCwd, "wf1", "run")).toThrowError(
      "disk on fire",
    );
  });

  it("RETHROWS the same non-trust error through assertWorkflowActionable (not a WorkflowTrustError)", () => {
    gatesMockState.workflowsDirsFail = true;
    expect(() =>
      assertWorkflowActionable(untrustedCwd, "wf1", "run"),
    ).toThrowError("disk on fire");
    try {
      assertWorkflowActionable(untrustedCwd, "wf1", "run");
      expect.unreachable("expected assertWorkflowActionable to throw");
    } catch (e) {
      expect(e).not.toBeInstanceOf(WorkflowTrustError);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toBe("disk on fire");
    }
  });
});

// ---------------------------------------------------------------------------
// canWorkflowAction — the untrusted policy matrix
// ---------------------------------------------------------------------------

describe("canWorkflowAction policy matrix (untrusted fail-closed)", () => {
  let tmp: string;
  let wfDir: string;
  let cwd: string; // trusted (under fixturesRoot)
  let untrustedRoot: string;
  let untrustedCwd: string; // sibling temp tree (untrusted)

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-gates-matrix-"));
    wfDir = join(tmp, "workflows");
    mkdirSync(wfDir, { recursive: true });
    cwd = join(tmp, "project");
    mkdirSync(cwd, { recursive: true });
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-gates-untr-mat-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
  });

  it("untrusted: open/delete allowed for global scope, refused for project scope", () => {
    expect(canWorkflowAction(untrustedCwd, "wf1", "global", "open")).toBe(true);
    expect(canWorkflowAction(untrustedCwd, "wf1", "global", "delete")).toBe(
      true,
    );
    expect(canWorkflowAction(untrustedCwd, "wf1", "project", "open")).toBe(
      false,
    );
    expect(canWorkflowAction(untrustedCwd, "wf1", "project", "delete")).toBe(
      false,
    );
  });

  it("untrusted: save/duplicate always refused, regardless of scope", () => {
    for (const scope of ["global", "project"] as const) {
      expect(canWorkflowAction(untrustedCwd, "wf1", scope, "save")).toBe(false);
      expect(canWorkflowAction(untrustedCwd, "wf1", scope, "duplicate")).toBe(
        false,
      );
    }
  });

  it("untrusted: run allowed while the project file is ABSENT from disk, refused once it exists (scope not in the contract)", () => {
    expect(canWorkflowAction(untrustedCwd, "wf1", "run")).toBe(true);
    writeWorkflow(wfDir, "wf1");
    expect(canWorkflowAction(untrustedCwd, "wf1", "run")).toBe(false);
  });

  it("trusted: every action is allowed (project scope, project file present)", () => {
    writeWorkflow(wfDir, "wf1");
    for (const action of ["open", "save", "duplicate", "delete"] as const) {
      expect(canWorkflowAction(cwd, "wf1", "project", action)).toBe(true);
    }
    // "run" has no scope argument by design — the type system enforces it.
    expect(canWorkflowAction(cwd, "wf1", "run")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// canWorkflowAction — run trust follows the resolved scope. A valid project
// file blocks an untrusted run; a malformed project file falls through to
// loadable global/bundled files.
// ---------------------------------------------------------------------------

describe("canWorkflowAction: run keys off the project file's disk presence (two-scope tree)", () => {
  let home: string;
  let savedHome: string | undefined;
  let globalWfDir: string;
  let untrustedRoot: string;
  let untrustedCwd: string; // sibling temp tree (untrusted)

  beforeEach(() => {
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-gates-untr-run-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(untrustedCwd, { recursive: true });
    // GLOBAL scope for a same-named file: a temp HOME's
    // ~/.little-coder/workflows (os.homedir() honors $HOME). NO
    // LITTLE_CODER_WORKFLOWS_DIR on purpose: under that override the
    // single dir doubles as the PROJECT dir for every cwd, so the
    // "global" file and the "project" file would be the same file.
    savedHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "lc-wf-gates-home-"));
    process.env.HOME = home;
    globalWfDir = join(home, ".little-coder", "workflows");
    mkdirSync(globalWfDir, { recursive: true });
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(untrustedRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("allows run: project file ABSENT, even with a loadable same-named global file", () => {
    writeWorkflow(globalWfDir, "wf1");
    expect(canWorkflowAction(untrustedCwd, "wf1", "run")).toBe(true);
  });

  it("refuses run: a valid project file blocks it even when a loadable same-named global exists", () => {
    writeWorkflow(globalWfDir, "wf1");
    const projectWfDir = join(untrustedCwd, ".little-coder", "workflows");
    mkdirSync(projectWfDir, { recursive: true });
    writeWorkflow(projectWfDir, "wf1");
    expect(canWorkflowAction(untrustedCwd, "wf1", "run")).toBe(false);
  });
});

describe("bundled workflows and malformed-project run resolution", () => {
  let root: string;
  let untrustedCwd: string;
  let trustedCwd: string;
  let projectWfDir: string;
  let bundledWfDir: string;
  let savedBundled: string | undefined;
  let savedOverride: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lc-wf-bundled-gates-"));
    untrustedCwd = join(root, "project");
    trustedCwd = join(
      fixturesRoot,
      `lc-wf-bundled-trusted-${Date.now()}-${Math.random()}`,
    );
    projectWfDir = join(untrustedCwd, ".little-coder", "workflows");
    bundledWfDir = join(root, "bundled");
    mkdirSync(projectWfDir, { recursive: true });
    mkdirSync(trustedCwd, { recursive: true });
    mkdirSync(bundledWfDir, { recursive: true });
    savedBundled = process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
    savedOverride = process.env.LITTLE_CODER_WORKFLOWS_DIR;
    process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = bundledWfDir;
    delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
  });

  afterEach(() => {
    if (savedBundled === undefined)
      delete process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR;
    else process.env.LITTLE_CODER_BUNDLED_WORKFLOWS_DIR = savedBundled;
    if (savedOverride === undefined)
      delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    else process.env.LITTLE_CODER_WORKFLOWS_DIR = savedOverride;
    rmSync(root, { recursive: true, force: true });
    rmSync(trustedCwd, { recursive: true, force: true });
  });

  it("keeps bundled workflows visible/trusted while saves are refused and delete is storage-guarded", () => {
    expect(isWorkflowVisible(false, "bundled")).toBe(true);
    expect(isWorkflowVisible(false, "project")).toBe(false);
    expect(isWorkflowVisible(false, "unknown" as never)).toBe(false);
    expect(canWorkflowAction(untrustedCwd, "wf1", "bundled", "open")).toBe(
      true,
    );
    expect(canWorkflowAction(untrustedCwd, "wf1", "bundled", "run")).toBe(true);
    expect(canWorkflowAction(untrustedCwd, "wf1", "bundled", "save")).toBe(
      false,
    );
    expect(canWorkflowAction(untrustedCwd, "wf1", "bundled", "delete")).toBe(
      true,
    );
    expect(
      workflowGateRefusal(trustedCwd, "wf1", "bundled", "delete"),
    ).toBeNull();
  });

  it("falls through a malformed project file to bundled, then fails closed when bundled is absent", () => {
    writeFileSync(join(projectWfDir, "wf1.json"), "{ not json");
    writeWorkflow(bundledWfDir, "wf1");
    expect(canWorkflowAction(untrustedCwd, "wf1", "run")).toBe(true);
    expect(workflowGateRefusal(untrustedCwd, "wf1", "run")).toBeNull();

    rmSync(join(bundledWfDir, "wf1.json"));
    expect(canWorkflowAction(untrustedCwd, "wf1", "run")).toBe(false);
    expect(workflowGateRefusal(untrustedCwd, "wf1", "run")).toContain(
      "project-scoped",
    );
  });
});

// ---------------------------------------------------------------------------
// Outer preflight failures still use the runner's durable ledger + marker.
// ---------------------------------------------------------------------------

describe("outer workflow preflight durability", () => {
  const sessionId = "sess-outer-preflight";
  let tmp: string;
  let wfDir: string;
  let delegRoot: string;
  let cwd: string;
  let untrustedRoot: string;
  let untrustedCwd: string;
  let savedWorkflowsDir: string | undefined;
  let savedDelegationsDir: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(fixturesRoot, "lc-wf-outer-preflight-"));
    wfDir = join(tmp, "workflows");
    delegRoot = join(tmp, "delegations");
    cwd = join(tmp, "project");
    untrustedRoot = mkdtempSync(join(tmpdir(), "lc-wf-outer-untrusted-"));
    untrustedCwd = join(untrustedRoot, "project");
    mkdirSync(wfDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(untrustedCwd, { recursive: true });
    writeWorkflow(wfDir, "wf1");
    savedWorkflowsDir = process.env.LITTLE_CODER_WORKFLOWS_DIR;
    savedDelegationsDir = process.env.LITTLE_CODER_DELEGATIONS_DIR;
    process.env.LITTLE_CODER_WORKFLOWS_DIR = wfDir;
    process.env.LITTLE_CODER_DELEGATIONS_DIR = delegRoot;
  });

  afterEach(() => {
    if (savedWorkflowsDir === undefined)
      delete process.env.LITTLE_CODER_WORKFLOWS_DIR;
    else process.env.LITTLE_CODER_WORKFLOWS_DIR = savedWorkflowsDir;
    if (savedDelegationsDir === undefined)
      delete process.env.LITTLE_CODER_DELEGATIONS_DIR;
    else process.env.LITTLE_CODER_DELEGATIONS_DIR = savedDelegationsDir;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(untrustedRoot, { recursive: true, force: true });
  });

  async function runAndInspect(
    runCwd: string,
    rawRest: string,
    expectedStatus: "ok" | "failed" = "failed",
  ): Promise<{
    marker: Record<string, unknown>;
    entries: Array<{ customType: string; data: Record<string, unknown> }>;
    notifications: Array<{ message: string; level?: string }>;
  }> {
    const entries: Array<{
      customType: string;
      data: Record<string, unknown>;
    }> = [];
    const notifications: Array<{ message: string; level?: string }> = [];
    const pi = {
      appendEntry: (customType: string, data: Record<string, unknown>) => {
        entries.push({ customType, data });
      },
      getFlag: () => false,
      events: { emit: () => {} },
    } as never;
    const ctx = {
      cwd: runCwd,
      sessionManager: { getHeader: () => ({ id: sessionId }) },
      ui: {
        notify: (message: string, level?: "info" | "warning" | "error") => {
          notifications.push({ message, level });
        },
      },
    } as never;
    await runWorkflowByName(pi, "wf1", rawRest, ctx);
    const marker = newestWorkflowRunMarkerMeta(
      join(delegRoot, sessionId),
    ).value;
    expect(marker).toBeTruthy();
    const runId = marker?.runId;
    expect(runId).toEqual(expect.any(String));
    const mine = entries.filter((entry) => entry.data.runId === runId);
    const starts = mine.filter((entry) => entry.data.phase === "start");
    const ends = mine.filter((entry) => entry.data.phase === "end");
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(starts[0].data.status).toBe("running");
    expect(ends[0].data.status).toBe(expectedStatus);
    expect(ends[0].data.startedAt).toEqual(expect.any(String));
    expect(ends[0].data.finishedAt).toEqual(expect.any(String));
    expect(marker?.status).toBe(expectedStatus);
    expect(marker?.finishedAt).toEqual(expect.any(String));
    return { marker: marker!, entries, notifications };
  }

  it("trust refusal records one failed start/end pair and state.json", async () => {
    const { marker, notifications } = await runAndInspect(
      untrustedCwd,
      "hello",
    );
    expect(marker.error).toContain("not trusted");
    expect(notifications).toContainEqual({
      message: expect.stringContaining("not trusted"),
      level: "warning",
    });
  });

  it("malformed arguments record the parse error in the durable failed run", async () => {
    const { marker, notifications } = await runAndInspect(cwd, "{bad");
    expect(marker.error).toContain("invalid JSON");
    expect(notifications.some((n) => n.message.includes("invalid JSON"))).toBe(
      true,
    );
  });

  it("normal execution still emits exactly one durable start/end pair", async () => {
    writeWorkflow(wfDir, "wf1", {
      nodes: {
        a: { type: "action", action: "notify", message: "{{args.msg}}" },
      },
    });
    const { marker, entries } = await runAndInspect(cwd, "hello", "ok");
    const mine = entries.filter((entry) => entry.data.runId === marker.runId);
    expect(mine.filter((entry) => entry.data.phase === "start")).toHaveLength(
      1,
    );
    expect(mine.filter((entry) => entry.data.phase === "end")).toHaveLength(1);
  });

  it("web validation failures carried by the child prompt are durable too", async () => {
    const error = "arg n: value must be a string";
    const { marker, notifications } = await runAndInspect(
      cwd,
      `${WORKFLOW_WEB_PREFLIGHT_PREFIX}${JSON.stringify({ error, level: "error" })}`,
    );
    expect(marker.error).toBe(error);
    expect(notifications).toContainEqual({ message: error, level: "error" });
  });
});
