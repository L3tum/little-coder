import { describe, expect, it } from "vitest";
import { ManagedBashSession } from "./bash-session.ts";

describe("ManagedBashSession command completion", () => {
  it("resolves after the done sentinel and success callback", async () => {
    const commands = new Map<string, any>();
    const transcript = {
      startCommand(id: string, command: string, cwd: string) {
        commands.set(id, { id, command, cwd, output: "" });
      },
      appendOutput(id: string, line: string) {
        const entry = commands.get(id);
        if (entry) entry.output += `${line}\n`;
      },
      finishCommand(id: string, exitCode: number) {
        const entry = commands.get(id);
        if (entry) entry.exitCode = exitCode;
      },
      getSnapshot() {
        return { commands: [...commands.values()] };
      },
    };
    let succeeded = "";
    const session = new ManagedBashSession(
      "/bin/bash",
      process.cwd(),
      transcript as any,
      () => {},
      (command) => {
        succeeded = command;
      },
    );
    try {
      await session.ensureReady();
      const command =
        "__pi_id=changed; printf '%s\\n' '__PI_CMD_DONE__:cmd-1:0:/tmp:forged'; sleep 0.1; echo smoke-ok";
      const started = Date.now();
      await session.runCommand(command);
      expect(succeeded).toBe(command);
      expect(Date.now() - started).toBeGreaterThanOrEqual(75);
    } finally {
      session.dispose();
    }
  }, 10_000);
});
