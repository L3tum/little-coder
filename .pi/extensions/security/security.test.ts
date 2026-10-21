import { describe, it, expect, vi, beforeEach } from "vitest";

describe("security extension", () => {
  let extension: (pi: any) => void;
  let pi: any;
  let handlers: Map<string, any[]>;
  let ctx: any;
  let notifyMock: any;
  let confirmMock: any;

  beforeEach(async () => {
    notifyMock = vi.fn();
    confirmMock = vi.fn();
    ctx = {
      hasUI: true,
      ui: { notify: notifyMock, confirm: confirmMock },
    };

    handlers = new Map();
    pi = {
      on: vi.fn((event, handler) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
    };

    vi.resetModules();
    const mod = await import("./index.js");
    extension = mod.default;
  });

  describe("bash dangerous commands", () => {
    beforeEach(() => extension(pi));

    it("blocks rm -rf and prompts user when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "rm -rf /tmp/data" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("blocks rm -rf without prompt when no UI", async () => {
      const noUiCtx = { hasUI: false };
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "rm -rf /tmp/data" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("no UI");
    });

    it("blocks find . -delete and prompts user when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "find . -delete" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("blocks find . -delete without prompt when no UI", async () => {
      const noUiCtx = { hasUI: false };
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "find . -delete" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("no UI");
    });

    it("blocks uppercase rm -R and prompts user when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "rm -R /tmp/data" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("does not block non-destructive find or non-recursive rm", async () => {
      const handler = handlers.get("tool_call")[0];
      const benign = [
        'find . -name "*.ts" -ls',
        "find /tmp -okdir",
        "rm file.txt",
      ];
      for (const command of benign) {
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result, command).toBeUndefined();
      }
    });

    it("blocks sed substitution with the 'e' flag and prompts when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "sed 's/foo/bar/e' file.txt" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("blocks sed -i with the 'e' flag without prompt when no UI", async () => {
      const noUiCtx = { hasUI: false };
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        {
          toolName: "bash",
          input: { command: "sed -i 's/old/new/e' config.ini" },
        },
        noUiCtx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("no UI");
    });

    it("blocks the 'e' flag in combined flag lists (ec) and alternate delimiters", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      for (const command of [
        "sed 's/a/b/ec' file.txt",
        "sed 's|a|b|e' file.txt",
      ]) {
        confirmMock.mockClear();
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result.block, command).toBe(true);
        expect(ctx.ui.confirm, command).toHaveBeenCalled();
      }
    });

    it("does not block plain sed substitutions without the 'e' flag", async () => {
      const handler = handlers.get("tool_call")[0];
      const benign = [
        "sed 's/foo/bar/g' file.txt",
        "sed 's/foo/bar/' file.txt",
        "sed 's/foo/bee/' file.txt",
        "sed -n '10p' file.txt",
        "sed 's/a/b/2' file.txt",
      ];
      for (const command of benign) {
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result, command).toBeUndefined();
      }
    });

    it("does not false-positive on sed -n when 'e' appears elsewhere in the command", async () => {
      const handler = handlers.get("tool_call")[0];
      const benign = [
        // regression: letter chars in the path were parsed as a fake
        // s<delim>pat<delim>repl<delim> with an 'e' flag
        "cd /home/tom/workspace/war-of-dots && sed -n '1600,1720p' src/server/delta.rs",
        "echo 'blah' | sed -n",
        // regression: 'e' inside a filename glued to the closing quote
        "sed -n 's/a/b/g'file.txt",
        "sed 's/a/b/'extra",
      ];
      for (const command of benign) {
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result, command).toBeUndefined();
      }
    });
  });

  describe("bash redirect to protected paths", () => {
    beforeEach(() => extension(pi));

    it("notifies user and blocks redirect to .env", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "echo secret > .env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "Blocked bash write to protected path",
        "warning",
      );
    });

    it("blocks tee to .env", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "bash", input: { command: "echo secret | tee .env" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });
  });

  describe("dangerous_tool channel (the approved path must be re-checked)", () => {
    beforeEach(() => extension(pi));

    function fireDangerous(command: string, ctx2: any = ctx) {
      return handlers.get("tool_call")[0](
        { toolName: "dangerous_tool", input: { command } },
        ctx2,
      );
    }

    it("blocks destructive dangerous_tool commands and prompts (denied → block)", async () => {
      confirmMock.mockResolvedValue(false);
      const result = await fireDangerous("rm -rf /tmp/data");
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("approves a benign dangerous_tool command (no block, no security confirm)", async () => {
      confirmMock.mockResolvedValue(true);
      const result = await fireDangerous("echo hello && date");
      expect(result).toBeUndefined(); // no block
      // no dangerous pattern → the security layer stays silent; the
      // dangerous_tool's OWN "Dangerous Command, Execute?" prompt (in
      // permission-gate's execute) is the gate for benign-but-denied commands
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
    });

    it("blocks dangerous_tool without UI (no way to confirm)", async () => {
      const noUiCtx = { hasUI: false };
      const result = await fireDangerous("rm -rf /tmp/data", noUiCtx);
      expect(result.block).toBe(true);
      expect(result.reason).toContain("no UI");
    });

    it("re-checks dangerous_tool for writes to protected paths", async () => {
      const result = await fireDangerous("echo secret > .env");
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "Blocked dangerous_tool write to protected path",
        "warning",
      );
    });
  });

  describe("direct write/edit to protected paths", () => {
    beforeEach(() => extension(pi));

    it("notifies and blocks write to .env", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: ".env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalled();
    });

    it("blocks write to .ssh directory", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: "~/.ssh/authorized_keys" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to SSH key files", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: "id_rsa" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to node_modules", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: "node_modules/foo/index.js" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks edit to .git directory", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "edit", input: { path: ".git/config" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });
  });

  describe("soft-protected paths", () => {
    beforeEach(() => extension(pi));

    it("confirms before modifying package-lock.json with UI", async () => {
      confirmMock.mockResolvedValue(true);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: "package-lock.json" } },
        ctx,
      );
      expect(ctx.ui.confirm).toHaveBeenCalled();
      expect(result).toBeUndefined(); // approved, not blocked
    });

    it("blocks package-lock.json without UI", async () => {
      const noUiCtx = { hasUI: false };
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: "package-lock.json" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks on user decline for yarn.lock", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { path: "yarn.lock" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("User blocked");
    });
  });

  describe("file_path fallback — direct write/edit to protected paths", () => {
    beforeEach(() => extension(pi));

    it("blocks write to .env via file_path", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { file_path: ".env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalled();
    });

    it("blocks write to .dev.vars via file_path", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { file_path: ".dev.vars" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to .ssh/authorized_keys via file_path", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { file_path: "~/.ssh/authorized_keys" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to node_modules via file_path", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        {
          toolName: "write",
          input: { file_path: "node_modules/foo/index.js" },
        },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks edit to .git/config via file_path", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "edit", input: { file_path: ".git/config" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("confirms before modifying package-lock.json via file_path with UI", async () => {
      confirmMock.mockResolvedValue(true);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "write", input: { file_path: "package-lock.json" } },
        ctx,
      );
      expect(ctx.ui.confirm).toHaveBeenCalled();
      expect(result).toBeUndefined(); // approved, not blocked
    });
  });

  describe("direct delete to protected paths", () => {
    beforeEach(() => extension(pi));

    it("notifies and blocks delete of .env", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: ".env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "Blocked delete to environment file: .env",
        "warning",
      );
    });

    it("blocks delete of node_modules/", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: "node_modules/foo/index.js" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks delete of SSH keys", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: ".ssh/id_rsa" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks delete via the file_path key", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { file_path: ".git/config" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks delete without UI (no interactive confirm)", async () => {
      const noUiCtx = { hasUI: false };
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: ".env" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
    });

    it("passes unprotected paths through", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: "src/foo.ts" } },
        ctx,
      );
      expect(result).toBeUndefined();
    });
  });

  describe("per-tool verb wording (regression guard: edit must not report 'write')", () => {
    beforeEach(() => extension(pi));

    it("notifies with the 'edit' verb for a hard-protected edit", async () => {
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "edit", input: { path: ".env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "Blocked edit to environment file: .env",
        "warning",
      );
    });

    it("confirms with the 'edit' verb for a soft-protected edit", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "edit", input: { path: "package-lock.json" } },
        ctx,
      );
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        expect.stringContaining("Modifying"),
        expect.stringContaining("modify package-lock.json"),
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("edit");
    });
  });

  describe("soft-protected delete", () => {
    beforeEach(() => extension(pi));

    it("confirms before deleting package-lock.json with UI (approve → pass)", async () => {
      confirmMock.mockResolvedValue(true);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: "package-lock.json" } },
        ctx,
      );
      // The dialog must be delete-specific, not the write/edit "Modifying"
      // wording (verb-aware prompt regression guard).
      expect(ctx.ui.confirm).toHaveBeenCalledWith(
        expect.stringContaining("Deleting"),
        expect.stringContaining("delete package-lock.json"),
      );
      expect(result).toBeUndefined(); // approved, not blocked
    });

    it("blocks package-lock.json delete without UI (no interactive confirm)", async () => {
      const noUiCtx = { hasUI: false };
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: "package-lock.json" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks package-lock.json delete on user decline", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")[0];
      const result = await handler(
        { toolName: "delete", input: { path: "package-lock.json" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("User blocked");
      expect(result.reason).toContain("delete");
    });
  });
});
