/**
 * Shared setup for the per-module webui-state.*.test.ts suites (the split
 * of the former monolithic webui-state.test.ts — same helpers, same
 * per-test temp-agent-dir isolation, same sleeper/dead-pid utilities).
 *
 * Call `installWebUiStateTestHooks()` at the top level of each test file to
 * register the beforeEach/afterEach env isolation (PI_CODING_AGENT_DIR →
 * fresh temp dir per test, WEBUI_PORT restore, temp-dir cleanup, sleeper
 * kill).
 */
import { beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webUiStatePath } from "./webui-state.mjs";

export const tmpRoots: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevWebUiPort = process.env.WEBUI_PORT;
const prevWebUiAllowedOrigins = process.env.WEBUI_ALLOWED_ORIGINS;
let sleeper: ChildProcess | null = null;
let sleeperPid: number | null = null;

export function mkTmp(name: string): string {
  const p = mkdtempSync(join(tmpdir(), `lc-webui-${name}-`));
  tmpRoots.push(p);
  return p;
}

export function writeRaw(path: string, text: string): void {
  writeFileSync(path, text);
}

export function readStateRaw(): Record<string, unknown> {
  return JSON.parse(readFileSync(webUiStatePath(), "utf-8"));
}

export function writeState(doc: Record<string, unknown>): void {
  writeRaw(webUiStatePath(), JSON.stringify(doc));
}

export function settingsPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
}

/** Find a pid that is (almost certainly) dead: spawn a node child and wait. */
export function getDeadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], {
      stdio: "ignore",
    });
    child.on("exit", () => resolve(child.pid as number));
  });
}

/** A live pid other than process.pid (for live-other-member tests). */
export async function startSleeper(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((r) => child.once("spawn", () => r()));
  sleeper = child;
  sleeperPid = child.pid as number;
  return sleeperPid;
}

export function stopSleeper(): void {
  if (sleeper && !sleeper.killed) sleeper.kill("SIGKILL");
  sleeper = null;
  sleeperPid = null;
}

/**
 * Register the per-test isolation hooks (fresh agent dir, env restore,
 * temp cleanup, sleeper kill). Call once at the top level of a test file.
 */
export function installWebUiStateTestHooks(): void {
  beforeEach(() => {
    process.env.PI_CODING_AGENT_DIR = mkTmp("agent");
  });

  afterEach(() => {
    stopSleeper();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevWebUiPort === undefined) delete process.env.WEBUI_PORT;
    else process.env.WEBUI_PORT = prevWebUiPort;
    if (prevWebUiAllowedOrigins === undefined)
      delete process.env.WEBUI_ALLOWED_ORIGINS;
    else process.env.WEBUI_ALLOWED_ORIGINS = prevWebUiAllowedOrigins;
    while (tmpRoots.length > 0) {
      const p = tmpRoots.pop()!;
      rmSync(p, { recursive: true, force: true });
    }
  });
}
