import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const moduleHome = "/tmp/little-coder-test-setup-module-home";
const beforeEachHome = "/tmp/little-coder-test-setup-before-each-home";
let homeAtBeforeEach: string | undefined;

// This assignment intentionally happens after the setup file has captured the
// worker HOME. It must remain the baseline for tests in this file.
process.env.HOME = moduleHome;

beforeEach(() => {
  // The setup file's beforeEach runs first and snapshots HOME. Record that
  // baseline before the nested beforeEach below intentionally changes it.
  homeAtBeforeEach = process.env.HOME;
});

afterEach(() => {
  // Simulate a suite that leaves HOME deleted. The central afterEach must
  // restore the snapshot rather than allowing this deletion to leak.
  delete process.env.HOME;
});

afterAll(() => {
  // Simulate a suite that mutates HOME and timers during its own afterAll.
  // The setup file's file-level cleanup must run afterward and restore both.
  process.env.HOME = "/tmp/little-coder-test-setup-after-all-home";
  vi.useFakeTimers();
});

describe("module-scope HOME and timer cleanup", () => {
  it("preserves the module-scope baseline and leaves fake timers behind", () => {
    expect(homeAtBeforeEach).toBe(moduleHome);
    expect(process.env.HOME).toBe(moduleHome);
    process.env.HOME = "/tmp/little-coder-test-setup-test-body-home";
    vi.useFakeTimers();
  });

  it("does not leak HOME or fake timers into the next test", () => {
    expect(homeAtBeforeEach).toBe(moduleHome);
    expect(process.env.HOME).toBe(moduleHome);
    expect(vi.isFakeTimers()).toBe(false);
  });
});

describe("beforeEach HOME", () => {
  beforeEach(() => {
    process.env.HOME = beforeEachHome;
  });

  it("keeps the intentional beforeEach value available to the test", () => {
    expect(homeAtBeforeEach).toBe(moduleHome);
    expect(process.env.HOME).toBe(beforeEachHome);
    process.env.HOME = "/tmp/little-coder-test-setup-test-body-home";
    vi.useFakeTimers();
  });

  it("reapplies beforeEach HOME without inheriting the prior test mutation", () => {
    expect(homeAtBeforeEach).toBe(moduleHome);
    expect(process.env.HOME).toBe(beforeEachHome);
    expect(vi.isFakeTimers()).toBe(false);
  });
});
