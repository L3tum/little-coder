import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeSecuritySessionOverrides } from "../_shared/security-session.mjs";

describe("security extension", () => {
  let extension: (pi: any) => void;
  let pi: any;
  let handlers: Map<string, any[]>;
  let commands: Map<string, any>;
  let ctx: any;
  let notifyMock: any;
  let confirmMock: any;
  // Hermetic policy sources for EVERY suite below (Tests Major-5): a
  // developer's own global security.prefixes/paths entries, project-
  // trust records, or sandbox env vars must not leak into these
  // assertions — every test runs against a scratch agent dir, an empty
  // pkg root, and a scratch (untrusted) project cwd.
  let agentDir: string;
  let pkgRoot: string;
  let projectCwd: string;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPkgRoot = process.env.LITTLE_CODER_PKG_ROOT;
  const prevBashAllow = process.env.LITTLE_CODER_BASH_ALLOW;
  const SANDBOX_ENV_KEYS = [
    "LITTLE_CODER_SANDBOX_PYTHON",
    "LITTLE_CODER_SANDBOX_TYPESCRIPT",
    "LITTLE_CODER_SANDBOX_DANGEROUS",
  ];
  const prevSandboxEnv: Record<string, string | undefined> = {};
  for (const k of SANDBOX_ENV_KEYS) prevSandboxEnv[k] = process.env[k];

  beforeEach(async () => {
    agentDir = mkdtempSync(join(tmpdir(), "sec-agent-"));
    pkgRoot = mkdtempSync(join(tmpdir(), "sec-pkg-")); // empty: no shadowing
    projectCwd = mkdtempSync(join(tmpdir(), "sec-cwd-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LITTLE_CODER_PKG_ROOT = pkgRoot;
    if (prevBashAllow === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    for (const k of SANDBOX_ENV_KEYS) delete process.env[k];
    notifyMock = vi.fn();
    confirmMock = vi.fn();
    ctx = {
      hasUI: true,
      cwd: projectCwd,
      ui: { notify: notifyMock, confirm: confirmMock },
    };

    handlers = new Map();
    commands = new Map();
    pi = {
      on: vi.fn((event, handler) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      }),
      registerCommand: vi.fn((name: string, def: unknown) => {
        commands.set(name, def);
      }),
    };

    vi.resetModules();
    const mod = await import("./index.js");
    extension = mod.default;
  });

  afterEach(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevPkgRoot === undefined) delete process.env.LITTLE_CODER_PKG_ROOT;
    else process.env.LITTLE_CODER_PKG_ROOT = prevPkgRoot;
    if (prevBashAllow === undefined) delete process.env.LITTLE_CODER_BASH_ALLOW;
    else process.env.LITTLE_CODER_BASH_ALLOW = prevBashAllow;
    for (const k of SANDBOX_ENV_KEYS)
      if (prevSandboxEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevSandboxEnv[k];
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  });

  describe("bash dangerous commands", () => {
    beforeEach(() => extension(pi));

    it("blocks rm -rf and prompts user when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "bash", input: { command: "rm -rf ./data" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("blocks rm -rf without prompt when no UI", async () => {
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "bash", input: { command: "rm -rf ./data" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("no UI");
    });

    it("auto-approves provably /tmp recursive deletes under the default ask policy", async () => {
      const handler = handlers.get("tool_call")![0];
      for (const command of [
        "rm -rf /tmp/data",
        "find /tmp/sub -delete",
        String.raw`find /tmp/build -exec rm -rf {} \;`,
      ]) {
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result, command).toBeUndefined();
      }
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
    });

    it("blocks find . -delete and prompts user when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "bash", input: { command: "find . -delete" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("blocks find . -delete without prompt when no UI", async () => {
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "bash", input: { command: "find . -delete" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("no UI");
    });

    it("blocks uppercase rm -R and prompts user when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "bash", input: { command: "rm -R ./data" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("does not block non-destructive find or non-recursive rm", async () => {
      const handler = handlers.get("tool_call")![0];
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

    it("does not block find -exec whose inner command is safe", async () => {
      // The find runs only a plain read; like `grep -r` it is not destructive,
      // so it must not be confirmed — matching the permission-gate.
      const handler = handlers.get("tool_call")![0];
      const benign = [
        "find . -exec grep x {} \\;",
        "find . -exec grep -l foo {} +",
        String.raw`find . -name '*.ts' -exec wc -l {} \;`,
      ];
      for (const command of benign) {
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result, command).toBeUndefined();
      }
    });

    it("blocks find -exec that runs a destructive inner command", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
      for (const command of [
        "find . -exec rm -rf {} \\;",
        "find . -exec sudo rm {} +",
      ]) {
        const result = await handler(
          { toolName: "bash", input: { command } },
          ctx,
        );
        expect(result?.block, command).toBe(true);
      }
    });

    it("blocks sed substitution with the 'e' flag and prompts when UI is available", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "bash", input: { command: "sed 's/foo/bar/e' file.txt" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.confirm).toHaveBeenCalled();
    });

    it("blocks sed -i with the 'e' flag without prompt when no UI", async () => {
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      return handlers.get("tool_call")![0](
        { toolName: "dangerous_tool", input: { command } },
        ctx2,
      );
    }

    it("destructive dangerous_tool passes the security layer (the tool's own prompt is the checkpoint)", async () => {
      confirmMock.mockResolvedValue(false);
      const result = await fireDangerous("rm -rf /tmp/data");
      // Re-based (security-prefix unification): the security layer no
      // longer adds a destructive-pattern confirm on this channel —
      // dangerous_tool's OWN "Command not on the allowlist — run it?" prompt inside
      // execute is the single human checkpoint for this exact command.
      // (≥1 checkpoint per executed call, ≤1 confirm.)
      expect(result).toBeUndefined();
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
    });

    it("approves a benign dangerous_tool command (no block, no security confirm)", async () => {
      confirmMock.mockResolvedValue(true);
      const result = await fireDangerous("echo hello && date");
      expect(result).toBeUndefined(); // no block
      // no dangerous pattern → the security layer stays silent; the
      // dangerous_tool's OWN "Command not on the allowlist — run it?" prompt (in
      // permission-gate's execute) is the gate for benign-but-denied commands
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
    });

    it("dangerous_tool without UI passes the security layer (the tool's own headless fail-closed blocks it)", async () => {
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const result = await fireDangerous("rm -rf /tmp/data", noUiCtx);
      // Re-based: no security-layer confirm exists on this channel, so a
      // headless destructive dangerous_tool is not blocked HERE — the
      // tool's own execute() fails closed headless for it.
      expect(result).toBeUndefined();
    });

    it("re-checks dangerous_tool for writes to protected paths", async () => {
      const result = await fireDangerous("echo secret > .env");
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "Blocked dangerous_tool write to protected path",
        "warning",
      );
    });

    it("allows sourced read-only scripts with dynamic shell expansions", async () => {
      mkdirSync(join(projectCwd, "tools"), { recursive: true });
      writeFileSync(
        join(projectCwd, "tools/check-whitespace.sh"),
        [
          "set -euo pipefail",
          'REPO_ROOT="$(git rev-parse --show-toplevel)"',
          'cd "$REPO_ROOT"',
          'mapfile -t FILES < <(printf "%s\\n" "$REPO_ROOT")',
          'for f in "${FILES[@]}"; do',
          '  [[ -s "$f" ]] || continue',
          '  if [[ -n "$(tail -c1 -- "$f")" ]]; then',
          '    finalnl+=("$f")',
          "  fi",
          "done",
          "inert=('$(echo x > .env)')",
        ].join("\n"),
      );

      expect(
        await fireDangerous("source tools/check-whitespace.sh"),
      ).toBeUndefined();
    });

    it("still blocks protected writes inside sourced dynamic scripts", async () => {
      mkdirSync(join(projectCwd, "tools"), { recursive: true });
      writeFileSync(
        join(projectCwd, "tools/check-whitespace.sh"),
        [
          'REPO_ROOT="$(git rev-parse --show-toplevel)"',
          'echo "$(tail -c1 -- "$REPO_ROOT")"',
          "if (($#)); then",
          "  echo secret > .env",
          "fi",
        ].join("\n"),
      );

      expect(
        await fireDangerous("source tools/check-whitespace.sh"),
      ).toMatchObject({ block: true });
    });

    it("scans real substitutions in array assignments but not quoted ones", async () => {
      writeFileSync(join(projectCwd, "array.sh"), "values=($(echo x > .env))");
      expect(await fireDangerous("source array.sh")).toMatchObject({
        block: true,
      });
    });

    it("blocks policy-denied writes after an unknown cd in sourced scripts", async () => {
      mkdirSync(join(projectCwd, "elsewhere"));
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          little_coder: {
            security: {
              paths: { [join(projectCwd, "elsewhere", "notes.txt")]: "deny" },
            },
          },
        }),
      );
      for (const cdCommand of ['cd "$DIR"', 'cd -P "$DIR"']) {
        writeFileSync(
          join(projectCwd, "unknown-cd.sh"),
          ["DIR=elsewhere", cdCommand, "echo x > notes.txt"].join("\n"),
        );
        expect(await fireDangerous("source unknown-cd.sh")).toMatchObject({
          block: true,
        });
      }
    });
  });

  describe("direct write/edit to protected paths", () => {
    beforeEach(() => extension(pi));

    it("notifies and blocks write to .env", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { path: ".env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalled();
    });

    it("blocks write to .ssh directory", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { path: "~/.ssh/authorized_keys" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to SSH key files", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { path: "id_rsa" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to node_modules", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { path: "node_modules/foo/index.js" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks edit to .git directory", async () => {
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { path: "package-lock.json" } },
        ctx,
      );
      expect(ctx.ui.confirm).toHaveBeenCalled();
      expect(result).toBeUndefined(); // approved, not blocked
    });

    it("blocks package-lock.json without UI", async () => {
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { path: "package-lock.json" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks on user decline for yarn.lock", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { file_path: ".env" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(ctx.ui.notify).toHaveBeenCalled();
    });

    it("blocks write to .dev.vars via file_path", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { file_path: ".dev.vars" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to .ssh/authorized_keys via file_path", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "write", input: { file_path: "~/.ssh/authorized_keys" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks write to node_modules via file_path", async () => {
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "edit", input: { file_path: ".git/config" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("confirms before modifying package-lock.json via file_path with UI", async () => {
      confirmMock.mockResolvedValue(true);
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "delete", input: { path: "node_modules/foo/index.js" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks delete of SSH keys", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "delete", input: { path: ".ssh/id_rsa" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks delete via the file_path key", async () => {
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "delete", input: { file_path: ".git/config" } },
        ctx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks delete without UI (no interactive confirm)", async () => {
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "delete", input: { path: ".env" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
    });

    it("passes unprotected paths through", async () => {
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const handler = handlers.get("tool_call")![0];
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
      const noUiCtx = { hasUI: false, cwd: projectCwd };
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "delete", input: { path: "package-lock.json" } },
        noUiCtx,
      );
      expect(result.block).toBe(true);
    });

    it("blocks package-lock.json delete on user decline", async () => {
      confirmMock.mockResolvedValue(false);
      const handler = handlers.get("tool_call")![0];
      const result = await handler(
        { toolName: "delete", input: { path: "package-lock.json" } },
        ctx,
      );
      expect(result.block).toBe(true);
      expect(result.reason).toContain("User blocked");
      expect(result.reason).toContain("delete");
    });
  });

  // ── Policy-driven behavior (little_coder.security.*). Hermetic: the
  // factory.test.ts idiom — PI_CODING_AGENT_DIR + LITTLE_CODER_PKG_ROOT
  // point at scratch dirs, so the global settings file, the session
  // override store, and the gate-approval marker all land inside the
  // scratch agentDir (never the real ~/.pi/agent).
  describe("path + prefix policies (hermetic scratch agentDir)", () => {
    let secExtension: (pi: any) => void;
    let secPi: any;
    let secHandlers: Map<string, any[]>;
    let secCommands: Map<string, any>;
    // (The scratch agentDir / pkgRoot / projectCwd + env setup live in the
    // OUTER beforeEach/afterEach — every suite in this file is hermetic.)

    function makeCtx(
      options: {
        hasUI?: boolean;
        sessionId?: string;
        confirmResult?: boolean;
      } = {},
    ): any {
      const sessionId = options.sessionId ?? "session-1";
      return {
        cwd: projectCwd,
        hasUI: options.hasUI ?? true,
        ui: {
          notify: vi.fn(),
          confirm: vi.fn().mockResolvedValue(options.confirmResult ?? false),
        },
        sessionManager: {
          getSessionId: () => sessionId,
          getCwd: () => projectCwd,
          getSessionFile: () => null,
        },
      };
    }

    function install() {
      secPi = {
        on: vi.fn((event: string, handler: any) => {
          secHandlers.set(event, [...(secHandlers.get(event) ?? []), handler]);
        }),
        registerCommand: vi.fn((name: string, def: any) => {
          secCommands.set(name, def);
        }),
      };
      secExtension(secPi);
    }

    function fire(event: any, ctx: any) {
      return secHandlers.get("tool_call")![0](event, ctx);
    }

    function writeGlobalSecurityPaths(paths: Record<string, string>) {
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ little_coder: { security: { paths } } }),
      );
    }

    function writeGlobalSecurityPrefixes(value: unknown) {
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ little_coder: { security: { prefixes: value } } }),
      );
    }

    /** Last message the mock UI was notified with (index, not .at(-1) —
     *  the project's lib target predates Array.prototype.at). */
    function lastNotify(ctx: any): string {
      const calls = ctx.ui.notify.mock.calls as unknown[][];
      return (calls[calls.length - 1]?.[0] as string) ?? "";
    }

    beforeEach(() => {
      // The outer beforeEach already created the scratch dirs, set the
      // env, and re-imported the extension module after vi.resetModules();
      // reuse that fresh instance.
      secHandlers = new Map();
      secCommands = new Map();
      secExtension = extension;
    });

    it("registers the six security commands", () => {
      install();
      expect([...secCommands.keys()].sort()).toEqual([
        "insecure-session",
        "security",
        "security-path",
        "security-prefix",
        "security-python",
        "security-ts",
      ]);
    });

    // ── (1) per-path policy: representative cases per channel × none/
    // deny/ask/allow ──────────────────────────────────────────────────
    describe("per-path policy: representative cases per channel", () => {
      const CHANNELS: Array<
        [
          string,
          (cwd: string) => { toolName: string; input: Record<string, unknown> },
        ]
      > = [
        ["write", () => ({ toolName: "write", input: { path: ".env" } })],
        ["edit", () => ({ toolName: "edit", input: { path: ".env" } })],
        ["delete", () => ({ toolName: "delete", input: { path: ".env" } })],
        [
          "bash H1",
          () => ({
            toolName: "bash",
            input: { command: "echo secret > .env" },
          }),
        ],
        [
          "dangerous_tool H1",
          () => ({
            toolName: "dangerous_tool",
            input: { command: "echo secret > .env" },
          }),
        ],
      ];

      const setPolicy = (policy: "deny" | "ask" | "allow") =>
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: policy });

      for (const [channel, eventOf] of CHANNELS) {
        it(`${channel}: 'none' keeps today's behavior (hard block, no confirm)`, async () => {
          install();
          const ctx = makeCtx();
          const result = await fire(eventOf(projectCwd), ctx);
          expect(result).toMatchObject({ block: true });
          expect(ctx.ui.confirm).not.toHaveBeenCalled();
          if (channel === "write" || channel === "edit" || channel === "delete")
            expect(ctx.ui.notify).toHaveBeenCalledWith(
              `Blocked ${channel} to environment file: .env`,
              "warning",
            );
          else
            expect(ctx.ui.notify).toHaveBeenCalledWith(
              `Blocked ${channel === "bash H1" ? "bash" : "dangerous_tool"} write to protected path`,
              "warning",
            );
        });

        it(`${channel}: 'deny' hard-blocks (no confirm)`, async () => {
          setPolicy("deny");
          install();
          const ctx = makeCtx();
          const result = await fire(eventOf(projectCwd), ctx);
          expect(result).toMatchObject({ block: true });
          expect(result.reason).toContain("security path policy 'deny'");
          expect(ctx.ui.confirm).not.toHaveBeenCalled();
        });

        it(`${channel}: 'ask' confirms — approve → pass, decline → block`, async () => {
          setPolicy("ask");
          install();
          const approveCtx = makeCtx({ confirmResult: true });
          expect(await fire(eventOf(projectCwd), approveCtx)).toBeUndefined();
          expect(approveCtx.ui.confirm).toHaveBeenCalledTimes(1);

          const declineCtx = makeCtx({ confirmResult: false });
          const blocked = await fire(eventOf(projectCwd), declineCtx);
          expect(blocked).toMatchObject({ block: true });
          expect(blocked.reason).toContain("security policy 'ask'");
        });

        it(`${channel}: 'allow' unblocks (no confirm) with an info notify`, async () => {
          setPolicy("allow");
          install();
          const ctx = makeCtx();
          expect(await fire(eventOf(projectCwd), ctx)).toBeUndefined();
          expect(ctx.ui.confirm).not.toHaveBeenCalled();
          // .env is hard-protected → the lifted block is named once
          expect(lastNotify(ctx)).toContain("(security policy 'allow')");
        });
      }

      it("'allow' on .env unblocks the H1 block and names the ABSOLUTE target", async () => {
        setPolicy("allow");
        install();
        const ctx = makeCtx();
        expect(
          await fire(
            { toolName: "bash", input: { command: "echo secret > .env" } },
            ctx,
          ),
        ).toBeUndefined();
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          `Allowed bash write to ${join(projectCwd, ".env")} (security policy 'allow')`,
          "info",
        );
      });

      it("'allow' on a DIFFERENT path never weakens .env (all channels)", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, "other.txt")]: "allow" });
        install();
        // positive control: the allowed path passes, no confirm
        const otherCtx = makeCtx();
        expect(
          await fire(
            { toolName: "write", input: { path: "other.txt" } },
            otherCtx,
          ),
        ).toBeUndefined();
        expect(otherCtx.ui.confirm).not.toHaveBeenCalled();
        // .env stays hard-blocked in every channel (its key has no entry)
        for (const [channel, eventOf] of CHANNELS) {
          const ctx = makeCtx();
          expect(await fire(eventOf(projectCwd), ctx), channel).toMatchObject({
            block: true,
          });
          expect(ctx.ui.confirm, channel).not.toHaveBeenCalled();
        }
      });

      it("'deny' on a NON-protected path hard-blocks writes (and deletes) to it", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, "notes.txt")]: "deny" });
        install();
        const w = await fire(
          { toolName: "write", input: { path: "notes.txt" } },
          makeCtx(),
        );
        expect(w).toMatchObject({ block: true });
        expect(w.reason).toContain("security path policy 'deny'");
        const d = await fire(
          { toolName: "delete", input: { path: "notes.txt" } },
          makeCtx(),
        );
        expect(d).toMatchObject({ block: true });
        expect(d.reason).toContain("security path policy 'deny'");
        // an unprotected path without a policy still passes through
        expect(
          await fire(
            { toolName: "write", input: { path: "src/foo.ts" } },
            makeCtx(),
          ),
        ).toBeUndefined();
      });
    });

    // ── (2) no-UI → block: every NEW confirm category fails closed ──
    describe("no-UI → block (the new confirm categories fail closed)", () => {
      it("prefix 'ask' confirm: headless bash blocks with no UI calls", async () => {
        writeGlobalSecurityPrefixes({ global: { "rm ": "ask" } });
        install();
        const ctx = makeCtx({ hasUI: false });
        const result = await fire(
          { toolName: "bash", input: { command: "rm -rf /tmp/data" } },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("no UI to confirm");
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
        expect(ctx.ui.notify).not.toHaveBeenCalled();
      });

      it("path 'ask' confirm (direct tool): headless write blocks with no UI calls", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, "notes.txt")]: "ask" });
        install();
        const ctx = makeCtx({ hasUI: false });
        const result = await fire(
          { toolName: "write", input: { path: "notes.txt" } },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("no UI to confirm");
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      });

      it("path 'ask' confirm (bash H1): headless redirect blocks with no UI calls", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "ask" });
        install();
        const ctx = makeCtx({ hasUI: false });
        const result = await fire(
          { toolName: "bash", input: { command: "echo secret > .env" } },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("no UI to confirm");
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      });
    });

    // ── (3) per-segment prefix walk: strictest wins (mirrors the gate) ──
    describe("per-segment prefix walk (strictest wins — mirrors the gate)", () => {
      it("a 'deny' in a LATER segment blocks even when the first segment is 'allow' (regression: whole-command walk)", async () => {
        writeGlobalSecurityPrefixes({
          global: { "cd ": "allow", "rm ": "deny" },
        });
        install();
        const ctx = makeCtx();
        const result = await fire(
          { toolName: "bash", input: { command: "cd /tmp && rm -rf x" } },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("security prefix policy 'deny'");
        expect(result.reason).toContain('"rm "');
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      });

      it("a 'deny' after `;`, `||` or a newline separator blocks too", async () => {
        writeGlobalSecurityPrefixes({ global: { "rm ": "deny" } });
        install();
        for (const command of [
          "true; rm -rf x",
          "true || rm -rf x",
          "true\nrm -rf x",
        ]) {
          const ctx = makeCtx();
          const result = await fire(
            { toolName: "bash", input: { command } },
            ctx,
          );
          expect(result, command).toMatchObject({ block: true });
          expect(result.reason, command).toContain(
            "security prefix policy 'deny'",
          );
        }
      });

      it("an 'ask' in a later segment earns the single confirm (approve → pass, decline → block)", async () => {
        writeGlobalSecurityPrefixes({
          global: { "cd ": "allow", "ls ": "ask" },
        });
        install();
        const okCtx = makeCtx({ confirmResult: true });
        expect(
          await fire(
            { toolName: "bash", input: { command: "cd /tmp && ls -la" } },
            okCtx,
          ),
        ).toBeUndefined();
        expect(okCtx.ui.confirm).toHaveBeenCalledTimes(1);
        const noCtx = makeCtx({ confirmResult: false });
        const result = await fire(
          { toolName: "bash", input: { command: "cd /tmp && ls -la" } },
          noCtx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("denied by user");
      });

      it("the dangerous_tool channel honors a segment 'deny' too (deny beats the escape hatch)", async () => {
        writeGlobalSecurityPrefixes({
          global: { "cd ": "allow", "rm ": "deny" },
        });
        install();
        const ctx = makeCtx();
        const result = await fire(
          {
            toolName: "dangerous_tool",
            input: { command: "cd /tmp && rm -rf x" },
          },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("security prefix policy 'deny'");
      });

      it("a single-segment 'deny' hard-blocks dangerous_tool (the advertised guarantee, pinned)", async () => {
        writeGlobalSecurityPrefixes({ global: { "rm ": "deny" } });
        install();
        const ctx = makeCtx();
        const result = await fire(
          {
            toolName: "dangerous_tool",
            input: { command: "rm -rf /tmp/data" },
          },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("security prefix policy 'deny'");
      });

      it("an 'ask' prefix adds no extra prompt on dangerous_tool (the tool's own prompt is the single checkpoint)", async () => {
        writeGlobalSecurityPrefixes({ global: { "rm ": "ask" } });
        install();
        const ctx = makeCtx();
        const result = await fire(
          {
            toolName: "dangerous_tool",
            input: { command: "rm -rf /tmp/data" },
          },
          ctx,
        );
        expect(result).toBeUndefined();
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      });

      it("a denied prefix inside QUOTES is not a segment (no over-blocking; the gate's quote-aware scanner)", async () => {
        writeGlobalSecurityPrefixes({ global: { "ls ": "deny" } });
        install();
        const ctx = makeCtx();
        // A naive (quote-unaware) split would see an `ls -la` segment and
        // hard-block; the gate's scanner keeps the quoted string one
        // argument, so nothing executes `ls` and nothing blocks.
        const result = await fire(
          {
            toolName: "bash",
            input: { command: 'echo "ls -la && x"' },
          },
          ctx,
        );
        expect(result).toBeUndefined();
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      });

      it("a prefix written against the WHOLE compound command still blocks (never weaker than the old whole-command walk)", async () => {
        writeGlobalSecurityPrefixes({
          global: { "cd ": "allow", "cd /tmp && rm -rf x": "deny" },
        });
        install();
        const ctx = makeCtx();
        // Segment walk alone would see allow (`cd `) + no match — the
        // literal whole-command deny must still win (strictest across
        // segments AND the full command string).
        const result = await fire(
          { toolName: "bash", input: { command: "cd /tmp && rm -rf x" } },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("security prefix policy 'deny'");
      });

      it("an 'allow' segment suppresses the destructive-pattern net for the compound (documented tradeoff: one allow = one intent)", async () => {
        writeGlobalSecurityPrefixes({ global: { "make ": "allow" } });
        install();
        const ctx = makeCtx();
        // Before the per-segment walk, the whole-command string matched
        // no `make ` prefix and the destructive net prompted; strictest
        // across segments is now `allow` → no prompt. (A deny on ANY
        // segment still blocks — see the tests above.)
        const result = await fire(
          {
            toolName: "bash",
            input: { command: "make build && rm -rf /tmp/x" },
          },
          ctx,
        );
        expect(result).toBeUndefined();
        expect(ctx.ui.confirm).not.toHaveBeenCalled();
      });
    });

    // ── (4) H1 write-target extraction matrix ─────────────────────────
    describe("H1 write-target extraction matrix", () => {
      const CASES: Array<[string, (cwd: string) => string]> = [
        ["relative target", () => "echo secret > .env"],
        ["absolute target", (cwd) => `echo secret > ${join(cwd, ".env")}`],
        ["quoted (double) target", () => 'echo secret > ".env"'],
        ["quoted (single) target", () => "echo secret > '.env'"],
        ["tee plain", () => "echo secret | tee .env"],
        ["tee -a", () => "echo secret | tee -a .env"],
        ["cp src dst", () => "cp src .env"],
        ["mv src dst", () => "mv src .env"],
        ["cp .git/config destination", () => "cp evil.cfg .git/config"],
        ["cp nested .git destination", () => "cp evil.cfg .git/objects/ab/cd"],
        [
          "cp nested repository .git destination",
          (cwd) => `cp evil.cfg ${join(cwd, "nested", ".git", "config")}`,
        ],
        ["cp quoted .git destination", () => 'cp evil.cfg ".git/config"'],
        [
          "cp quoted semicolon source and protected destination",
          () => 'cp "src;file" .git/config',
        ],
        [
          "cp concatenated quoted repository prefix",
          () => 'cp src "repo"/.git/config',
        ],
        ["cp quoted space .git destination", () => 'cp src ".git/my config"'],
        ["cp escaped space .git destination", () => "cp src .git/my\\ config"],
        [
          "cp quoted fragment with space and protected suffix",
          () => 'cp src repo" with space"/.git/config',
        ],
        [
          "redirect quoted space .git destination",
          () => 'echo x > ".git/my config"',
        ],
        [
          "redirect escaped space .git destination",
          () => "echo x > .git/my\\ config",
        ],
        [
          "redirect quoted .git path containing another marker",
          () => 'echo x > ".git/my .env"',
        ],
        [
          "redirect quoted .git path containing an operator",
          () => 'echo x > ".git/a>b"',
        ],
        ["cp destination before stderr redirect", () => "cp src .env 2>&1"],
        [
          "cp .git destination before stderr redirect",
          () => "cp evil.cfg .git/config 2>&1",
        ],
        ["cp -t .git destination", () => "cp -t .git/config evil.cfg"],
        [
          "cp --target-directory .git destination",
          () => "cp --target-directory .git/config evil.cfg",
        ],
        [
          "cp --target-directory=.git destination",
          () => "cp --target-directory=.git/config evil.cfg",
        ],
        ["cp -t.git/config evil.cfg", () => "cp -t.git/config evil.cfg"],
        ["cp -t.git evil.cfg", () => "cp -t.git evil.cfg"],
        [
          "cp destination before separate suffix",
          () => "cp src .git/config --suffix .bak",
        ],
        ["mv .git/config destination", () => "mv evil.cfg .git/config"],
        ["redirect to .git/config", () => "echo x > .git/config"],
        ["nested sh -c redirect", () => "sh -c 'echo x > .git/config'"],
        [
          "nested sh -c quoted semicolon cp",
          () => "sh -c 'cp \"src;file\" .git/config'",
        ],
        [
          "nested double-quoted sh -c redirect",
          () => 'sh -c "echo x > \\".git/config\\""',
        ],
        ["quoted $PWD .git destination", () => 'echo x > "$PWD/.git/config"'],
        [
          "quoted absolute .git destination",
          () => 'cp evil.cfg "/tmp/repo/.git/config"',
        ],
        ["quoted $HOME .env destination", () => 'echo x > "$HOME/.env"'],
        ["tee .git/config", () => "echo x | tee .git/config"],
        ["tee later protected operand", () => "tee later .git/config"],
        ["tee -a later protected operand", () => "tee -a later .git/config"],
        [
          "tee output-error value then protected operand",
          () => "tee --output-error warn .git/config",
        ],
        [
          "tee bare output-error does not skip protected operand",
          () => "tee --output-error .git/config safe.cfg",
        ],
        ["tee option terminator protected operand", () => "tee -- .git/config"],
        ["tee multiple protected operands", () => "tee later .git/config .env"],
        [
          "tee protected operand before stderr redirect",
          () => "tee later .git/config 2>&1",
        ],
        [
          "nested tee later protected operand",
          () => "sh -c 'tee later .git/config'",
        ],
        ["cat > .git/config", () => "cat notes.txt > .git/config"],
        ["cat > file (with source)", () => "cat notes.txt > .env"],
        ["cat > file (bare)", () => "cat > .env"],
        ["~ expansion", () => "echo secret > ~/.env"],
        ["pem key destination", () => "echo secret > foo.pem"],
        ["key destination", () => "echo secret > foo.key"],
        [
          "protected write with NO policy key for the target",
          () => "echo secret > .env.bak",
        ],
        [
          "sub-variant target keeps its full name as the policy key",
          () => "echo secret > .env.local",
        ],
        [
          ".env.example exclusion still reports (and blocks) the .env base",
          () => "echo secret > .env.example",
        ],
      ];

      for (const [name, cmdOf] of CASES) {
        it(`unconditionally blocks: ${name}`, async () => {
          install();
          const ctx = makeCtx();
          const result = await fire(
            { toolName: "bash", input: { command: cmdOf(projectCwd) } },
            ctx,
          );
          expect(result, name).toMatchObject({ block: true });
          expect(result.reason, name).toBe(
            "Bash command writes to protected path",
          );
          expect(ctx.ui.confirm, name).not.toHaveBeenCalled();
        });
      }

      it("uses the active cwd for sequential protected-write policy lookup", async () => {
        const elsewhere = join(projectCwd, "elsewhere");
        mkdirSync(elsewhere);
        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "deny",
          [join(elsewhere, ".env")]: "allow",
        });
        install();
        const allowedCtx = makeCtx();
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "cd elsewhere; echo x > .env" },
            },
            allowedCtx,
          ),
        ).toBeUndefined();
        expect(lastNotify(allowedCtx)).toContain(join(elsewhere, ".env"));

        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "allow",
          [join(elsewhere, ".env")]: "deny",
        });
        const deniedCtx = makeCtx();
        const result = await fire(
          {
            toolName: "bash",
            input: { command: "cd elsewhere; echo x > .env" },
          },
          deniedCtx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toContain("security path policy 'deny'");
      });

      it("resolves ln -s links created earlier in the same command", async () => {
        mkdirSync(join(projectCwd, "safe"));
        install();
        for (const command of [
          "ln -s .git alias; echo x > alias/config",
          "ln -s .git alias | cat; echo x > alias/config",
          "ln -s .git alias & echo x > alias/config",
          "(ln -s .git alias); echo x > alias/config",
          "sh -c 'ln -s .git alias; echo x > alias/config'",
        ]) {
          const blocked = await fire(
            { toolName: "bash", input: { command } },
            makeCtx(),
          );
          expect(blocked, command).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "ln -s safe alias; echo x > alias/config" },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("resolves awk output expressions and respects assignment order", async () => {
        install();
        for (const command of [
          "awk -v f=.env 'BEGIN { print \"x\" > f }'",
          "awk -v f=.env 'BEGIN { print \"x\" > (f) }'",
          'awk -v d=./ \'BEGIN { print "x" > d ".env" }\'',
          'awk -v f=.env \'BEGIN { print "x" > f; f="safe" }\'',
        ]) {
          const result = await fire(
            { toolName: "bash", input: { command } },
            makeCtx(),
          );
          expect(result, command).toMatchObject({ block: true });
          expect(result.reason, command).toBe(
            "Bash command writes to protected path",
          );
        }
        for (const command of [
          'awk -v f=.env \'BEGIN { f="safe"; print "x" > f }\'',
          'awk -v d=./ \'BEGIN { print "x" > d "safe.txt" }\'',
          "awk '{ print \"a > b\" }'",
          "awk '{ print \"print x > y\" }'",
          'awk \'{ print "x" > "safe.txt" }\'',
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toBeUndefined();
        }
      });

      it("resolves virtual links in cd and command substitutions", async () => {
        mkdirSync(join(projectCwd, ".git"));
        mkdirSync(join(projectCwd, "safe"));
        install();
        for (const command of [
          "ln -s .git alias; cd alias; echo x > config",
          'ln -s .git alias; echo "$(echo x > alias/config)"',
          "ln -s .git alias; echo `echo x > alias/config`",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command: 'ln -s safe alias; echo "$(echo x > alias/config)"',
              },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("scans substitutions at their sequential command position", async () => {
        const elsewhere = join(projectCwd, "elsewhere");
        mkdirSync(elsewhere);
        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "allow",
          [join(elsewhere, ".env")]: "deny",
        });
        install();
        for (const command of [
          'cd elsewhere; echo "$(echo x > .env)"',
          "cd elsewhere; echo `echo x > .env`",
        ]) {
          const result = await fire(
            { toolName: "bash", input: { command } },
            makeCtx(),
          );
          expect(result, command).toMatchObject({ block: true });
          expect(result.reason, command).toContain(
            "security path policy 'deny'",
          );
        }
        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "deny",
          [join(elsewhere, ".env")]: "allow",
        });
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: 'cd elsewhere; echo "$(echo x > .env)"' },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("keeps brace-group cd scoped only for subshell elements", async () => {
        const scoped = join(projectCwd, "scoped");
        mkdirSync(scoped);
        writeGlobalSecurityPaths({ [join(scoped, ".env")]: "allow" });
        install();
        for (const command of [
          "{ cd scoped; } | cat; echo x > .env",
          "{ cd scoped; } & echo x > .env",
          "cat | { cd scoped; }; echo x > .env",
        ]) {
          const result = await fire(
            { toolName: "bash", input: { command } },
            makeCtx(),
          );
          expect(result, command).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "{ cd scoped; }; echo x > .env" },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("honors ln -n when replacing a symlink to a directory", async () => {
        mkdirSync(join(projectCwd, ".git"));
        mkdirSync(join(projectCwd, "safe"));
        symlinkSync("safe", join(projectCwd, "alias"), "dir");
        install();
        const result = await fire(
          {
            toolName: "bash",
            input: { command: "ln -sfn .git alias; echo x > alias/config" },
          },
          makeCtx(),
        );
        expect(result).toMatchObject({ block: true });
      });

      it("does not leak cd across pipeline, background, or subshell scopes", async () => {
        const scoped = join(projectCwd, "scoped");
        mkdirSync(scoped);
        writeGlobalSecurityPaths({ [join(scoped, "notes.txt")]: "allow" });
        install();
        for (const command of [
          "cd scoped | cat; echo x > notes.txt",
          "cd scoped & echo x > notes.txt",
          "(cd scoped); echo x > notes.txt",
        ]) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command } }, ctx),
            command,
          ).toBeUndefined();
        }
      });

      it("does not change active cwd for an invalid multi-operand cd", async () => {
        const first = join(projectCwd, "first");
        const second = join(projectCwd, "second");
        mkdirSync(first);
        mkdirSync(second);
        writeGlobalSecurityPaths({ [join(second, "notes.txt")]: "allow" });
        install();
        const ctx = makeCtx();
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "cd first second; echo x > notes.txt" },
            },
            ctx,
          ),
        ).toBeUndefined();
      });

      it("propagates cd from eval and source in the current shell", async () => {
        const scoped = join(projectCwd, "scoped");
        mkdirSync(scoped);
        writeFileSync(join(projectCwd, "script.sh"), "cd scoped\n");
        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "allow",
          [join(scoped, ".env")]: "deny",
        });
        install();
        for (const command of [
          "eval 'cd scoped'; echo x > .env",
          "source script.sh; echo x > .env",
          ". script.sh; echo x > .env",
        ]) {
          const result = await fire(
            { toolName: "bash", input: { command } },
            makeCtx(),
          );
          expect(result, command).toMatchObject({ block: true });
          expect(result.reason, command).toContain(
            "security path policy 'deny'",
          );
        }
        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "deny",
          [join(scoped, ".env")]: "allow",
        });
        for (const command of [
          "eval 'cd scoped'; echo x > .env",
          "source script.sh; echo x > .env",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toBeUndefined();
        }
      });

      it("restores cwd for skipped branches and nested brace groups", async () => {
        const scoped = join(projectCwd, "scoped");
        mkdirSync(scoped);
        writeGlobalSecurityPaths({
          [join(projectCwd, "notes.txt")]: "deny",
          [join(scoped, "notes.txt")]: "allow",
        });
        install();
        for (const command of [
          "false && cd scoped; echo x > notes.txt",
          "true || cd scoped; echo x > notes.txt",
          "if false; then cd scoped; fi; echo x > notes.txt",
          "while false; do cd scoped; done; echo x > notes.txt",
        ]) {
          const result = await fire(
            { toolName: "bash", input: { command } },
            makeCtx(),
          );
          expect(result, command).toMatchObject({ block: true });
          expect(result.reason, command).toContain(
            join(projectCwd, "notes.txt"),
          );
        }
        for (const command of [
          "true && cd scoped; echo x > notes.txt",
          "false || cd scoped; echo x > notes.txt",
          "if true; then cd scoped; fi; echo x > notes.txt",
          "while true; do cd scoped; break; done; echo x > notes.txt",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toBeUndefined();
        }
        writeGlobalSecurityPaths({
          [join(projectCwd, "notes.txt")]: "allow",
          [join(scoped, "notes.txt")]: "deny",
        });
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command: "{ { cd scoped; }; echo x > notes.txt; } | cat",
              },
            },
            makeCtx(),
          ),
        ).toMatchObject({ block: true });
      });

      it("updates virtual links for ln replacement, rm, and mv", async () => {
        mkdirSync(join(projectCwd, ".git"));
        mkdirSync(join(projectCwd, "safe"));
        symlinkSync("safe", join(projectCwd, "alias"), "dir");
        symlinkSync(".git", join(projectCwd, "other"), "dir");
        install();
        for (const command of [
          "rm alias; mv other alias; echo x > alias/config",
          "rm alias; mv -T other alias; echo x > alias/config",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command:
                  "rm alias; ln -sfn safe other; mv other alias; echo x > alias/config",
              },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command:
                  "ln -sfn .git alias; ln -sfn safe alias; echo x > alias/config",
              },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command:
                  "ln -sfn safe alias; ln -sfn .git alias; echo x > alias/config",
              },
            },
            makeCtx(),
          ),
        ).toMatchObject({ block: true });
      });

      it("ignores commented and END-only awk assignments and comparisons", async () => {
        install();
        for (const command of [
          'awk -v f=.env \'BEGIN { # f="safe"\n print "x" > f }\'',
          'awk -v f=.env \'END { f="safe" } BEGIN { print "x" > f }\'',
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: 'awk \'BEGIN { print ("a" > ".env") }\'' },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("ignores awk system() calls in comments", async () => {
        install();
        for (const command of [
          `awk '# system("echo > .env")'`,
          `awk 'BEGIN { # system("echo > .env")\n print "ok" }'`,
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toBeUndefined();
        }
        // The comment is inert, but a real write on the following line is
        // still protected and must not be hidden by the comment fix.
        const command = `awk 'BEGIN { # system("echo > .env")\n print "x" > ".env" }'`;
        expect(
          await fire({ toolName: "bash", input: { command } }, makeCtx()),
        ).toMatchObject({ block: true });
        const nested = `awk 'BEGIN { # system("echo > .env")\n system("echo > .env") }'`;
        expect(
          await fire(
            { toolName: "bash", input: { command: nested } },
            makeCtx(),
          ),
        ).toMatchObject({ block: true });
      });

      it("stops sourced scripts at return and isolates case substitutions", async () => {
        const scoped = join(projectCwd, "scoped");
        mkdirSync(scoped);
        writeFileSync(join(projectCwd, "return.sh"), "return\ncd scoped\n");
        writeGlobalSecurityPaths({
          [join(projectCwd, "notes.txt")]: "deny",
          [join(scoped, "notes.txt")]: "allow",
        });
        install();
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "source return.sh; echo x > notes.txt" },
            },
            makeCtx(),
          ),
        ).toMatchObject({ block: true });
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command:
                  "cd scoped\necho $(case x in x) cd ..;; esac)\necho x > notes.txt",
              },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("honors skipped compounds, function definitions, and case prefixes", async () => {
        mkdirSync(join(projectCwd, ".git"));
        mkdirSync(join(projectCwd, "safe"));
        install();
        for (const command of [
          "ln -s .git alias; false && ln -sfn safe alias; echo x > alias/config",
          "ln -s .git/config notes.txt; false && if false; then :; else cd /tmp; fi; echo x > notes.txt",
          "ln -s .git/config notes.txt; true || while true; do cd /tmp; done; echo x > notes.txt",
          "ln -s .git alias; f() { ln -sfn safe alias; }; echo x > alias/config",
          'echo "$(time case x in x) echo x > .env;; esac)"',
          'echo "$( ! case x in x) echo x > .env;; esac)"',
          'echo "$(time -- case x in x) echo x > .env;; esac)"',
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "false && echo x > .env" },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
        for (const command of [
          "if false; then echo x > .env; fi",
          "if true; then echo x > safe.txt; else echo x > .env; fi",
          "ln -s .git alias; if true; then ln -sfn safe alias; else ln -sfn .git alias; fi; echo x > alias/config",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toBeUndefined();
        }
        for (const command of [
          "if false; then echo x > safe.txt; else echo x > .env; fi",
          "ln -s .git alias; if false; then ln -sfn safe alias; fi; echo x > alias/config",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
      });

      it("models virtual ln rm and mv edge cases", async () => {
        for (const directory of [
          ".git",
          "safe",
          "src",
          "src/dir",
          "dest/nested",
        ])
          mkdirSync(join(projectCwd, directory), { recursive: true });
        install();
        for (const command of [
          "ln -s .git alias; ln -s safe alias; echo x > alias/config",
          "ln -s .git alias; rm alias/; ln -s safe alias; echo x > alias/config",
          "ln -s .git alias; ln -sT safe alias; echo x > alias/config",
          "ln -s .git alias; ln -sn safe alias; echo x > alias/config",
          "ln -s ../safe src/link; ln -s ../.git dest/safe; mv -T src/link dest/nested/link; echo x > dest/nested/link/config",
          "ln -s .git alias; ln -s safe other; mv other alias; echo x > alias/config",
          "ln -s ../.git src/safe; ln -s ../.git dest/safe; ln -s ../safe src/dir/link; mv -T src/dir dest/dir; echo x > dest/dir/link/config",
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: {
                command:
                  "ln -s .git alias; ln -sTf safe alias; echo x > alias/config",
              },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("handles awk regexes, nested END blocks, and sourced returns", async () => {
        install();
        for (const command of [
          'awk -v f=.env \'END { if (1) { x=1 }; f="safe" } BEGIN { print "x" > f }\'',
          'awk -v f=.env \'BEGIN {\n# c\n# c\n# c\n# c\n# c\n# c\n# c\n# c\nprint "x" > f; f="s"\n}\'',
          'awk \'BEGIN { print ("x" ~ /[(]/) > ".env" }\'',
          'awk \'BEGIN { if (match("#", /#/)) { print "x" > ".env" } }\'',
          'TARGET=.env awk \'BEGIN { f=ENVIRON["TARGET"]; print "x" > f }\'',
        ]) {
          expect(
            await fire({ toolName: "bash", input: { command } }, makeCtx()),
            command,
          ).toMatchObject({ block: true });
        }
        writeFileSync(
          join(projectCwd, "conditional-return.sh"),
          "if false; then return; fi\necho x > .env\n",
        );
        writeFileSync(
          join(projectCwd, "function-return.sh"),
          "f() { return; }\necho x > .env\n",
        );
        writeFileSync(
          join(projectCwd, "deferred-return.sh"),
          'return\necho "$(echo x > .env)"\n',
        );
        for (const script of ["conditional-return.sh", "function-return.sh"]) {
          expect(
            await fire(
              {
                toolName: "bash",
                input: { command: `source ${script}` },
              },
              makeCtx(),
            ),
            script,
          ).toMatchObject({ block: true });
        }
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "source deferred-return.sh" },
            },
            makeCtx(),
          ),
        ).toBeUndefined();
      });

      it("uses the scanner OLDPWD for ~- after cd", async () => {
        const elsewhere = join(projectCwd, "elsewhere");
        const wrongOld = join(projectCwd, "wrong-old");
        mkdirSync(elsewhere);
        mkdirSync(wrongOld);
        const previousOldPwd = process.env.OLDPWD;
        process.env.OLDPWD = wrongOld;
        try {
          writeGlobalSecurityPaths({ [join(wrongOld, "notes.txt")]: "allow" });
          install();
          const ctx = makeCtx();
          expect(
            await fire(
              {
                toolName: "bash",
                input: { command: "cd elsewhere; cd ~-; echo x > notes.txt" },
              },
              ctx,
            ),
          ).toBeUndefined();
          delete process.env.OLDPWD;
          expect(
            await fire(
              {
                toolName: "bash",
                input: { command: "cd -; echo x > safe.txt" },
              },
              ctx,
            ),
          ).toBeUndefined();
        } finally {
          if (previousOldPwd === undefined) delete process.env.OLDPWD;
          else process.env.OLDPWD = previousOldPwd;
        }
      });

      it("checks every tee operand when an earlier operand is allowed", async () => {
        writeGlobalSecurityPaths({
          [join(projectCwd, ".env")]: "allow",
        });
        install();
        const ctx = makeCtx();
        const result = await fire(
          {
            toolName: "bash",
            input: { command: "tee .env .git/config" },
          },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          `Allowed bash write to ${join(projectCwd, ".env")} (security policy 'allow')`,
          "info",
        );
      });

      it("targets that merely resemble protected patterns are not blocked (String.raw escape regression)", async () => {
        install();
        for (const cmd of [
          "echo x > environment.txt",
          "echo x > /tmp/envcheck",
          "echo x > .gitignore",
          "cp evil.cfg foo.git/config",
          "printf 'a > envx' > /tmp/pH.txt",
          'echo "a > .git/config"',
          'echo "foo.env > .git/config"',
          'echo "foo.env > .env"',
          'echo "foo .env > .git/config"',
          'echo "a\\n> .git/config"',
          "printf 'a > .git/config' > /tmp/pH.txt",
          "sh -c 'echo \"a > .git/config\"'",
          "echo sh -c 'echo x > .git/config'",
          "echo tee .git/config",
          "tee later safe.cfg",
          "tee --output-error safe.cfg other.cfg",
          'tee "foo .git/config"',
          'echo x > "foo .git/config"',
          'cp src "foo .git/config"',
          "echo x > foo.env",
          "echo x > foo\\ .env",
          "echo x > foo\\ .git/config",
          "echo x > foo.pem.bak",
          "cp src foo.env",
          "tee foo.env",
        ]) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command: cmd } }, ctx),
            cmd,
          ).toBeUndefined();
        }
      });

      it("cp/mv sources are reads, not write targets", async () => {
        install();
        for (const cmd of [
          "cp .git/config safe.cfg",
          "cp .git/config safe.cfg 2>&1",
          'cp "$PWD/.git/config" safe.cfg',
          "cp .git/config --target-directory=.",
          "cp src .git/config --target-directory=safe.cfg",
          "mv .git/config safe.cfg",
          "cp .git/config .gitignore",
          "echo .git/config | tee safe.cfg",
        ]) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command: cmd } }, ctx),
            cmd,
          ).toBeUndefined();
        }
      });

      it("scanner covers reviewer redirect and command-position forms", async () => {
        install();
        const blocked = [
          "echo x >| .git/config",
          "echo x >& .git/config",
          "echo x 1>& .git/config",
          "echo x 1>&.git/config",
          "if true; then tee later .git/config; fi",
          "(tee later .git/config)",
          "{ tee later .git/config; }",
          "! tee later .git/config",
          "time tee later .git/config",
          '"cp" src .git/config',
          "'tee' later .git/config",
          '"mv" src .git/config',
          "if true; then cp src .git/config; fi",
          "while true; do tee later .git/config; done",
          "for x in a b; do mv src .git/config; done",
          "case x in a) tee later .git/config;; esac",
          "foo() { cp src .git/config; }",
          "sudo -u root cp src .git/config",
          "command -p 'tee' later .git/config",
          "env -i cp src .git/config",
          "time -p tee later .git/config",
          "sh -c 'cp src '\"dest\"' .git/config'",
          "sh -c 'echo x > '\"'.git/config\"'",
          "sh -c '\"cp\" src .git/config'",
          "echo $(sh -c 'cp src .git/config')",
          "echo $(echo $(cp src .git/config))",
          'FOO="bar" cp src .git/config',
          "FOO=bar \\\n cp src .git/config",
          "cat <<EOF\n$(cp src .git/config)\nEOF",
          "cat <<EOF\n`cp src .git/config`\nEOF",
          "cat <<EOF\ncp src .git/config\nEOF\ntee later .git/config",
          "echo $((1 + $(cp src .git/config)))",
          "echo $((1 + `cp src .git/config`))",
          "env -S 'cp src .git/config'",
          "env --split-string='cp src .git/config'",
          "env -S 'tee later .git/config'",
          "sh -c \"echo x > '.git/config'\"",
          "sh -c 'echo x > \".git/config\"'",
          "sh -c 'c''p src .git/config'",
          "sh -c 't''ee later .git/config'",
          "sh -c 'c'p' src .git/config'",
          "sh -c 'echo x > .git/'config",
          "sh -c 'echo x > '\".git/config\"",
        ];
        for (const command of blocked) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command } }, ctx),
            command,
          ).toMatchObject({ block: true });
        }
      });

      it("scanner recurses through command substitutions and nested shell scripts", async () => {
        install();
        const blocked = [
          "echo $(cp src .git/config)",
          "echo `cp src .git/config`",
          'echo "$(tee later .git/config)"',
          "eval 'cp src .git/config'",
          "sh -c 'cp src .git/config'",
          "sh -c 'echo x > '.git/config'",
          "sh -c 'tee later '.git/config'",
          "sh -c 'echo $(cp src .git/config)'",
        ];
        for (const command of blocked) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command } }, ctx),
            command,
          ).toMatchObject({ block: true });
        }
      });

      it("scanner does not treat prose or fd merges as protected writes", async () => {
        install();
        const benign = [
          "echo cp src .git/config",
          "echo mv src .git/config",
          'echo "cp src .git/config"',
          "echo 'tee later .git/config'",
          "echo $(printf 'cp src .git/config')",
          "echo `printf 'cp src .git/config'`",
          "sh -c 'echo cp src .git/config'",
          "echo x 2>&1 .git/config",
          "echo x 2>&1 > safe.cfg",
          "echo x 1>&2",
          "echo x >&1",
          "echo 'if cp src .git/config'",
          'echo "time tee later .git/config"',
          "sh -c 'echo \"a > .git/config\"'",
          "echo $(printf 'tee later .git/config')",
          "echo `printf 'mv src .git/config'`",
          "echo x 2>&1 tee later .git/config",
          "printf '%s' 'cp src .git/config'",
          "'FOO=bar' cp src .git/config",
          "echo foo\\\nbar",
          "cat <<'EOF'\ncp src .git/config\necho x > .git/config\n$(cp src .git/config)\nEOF",
          "cat <<EOF\ncp src .git/config\necho x > .git/config\nEOF",
          "cat <<-EOF\n\tcp src .git/config\n\tEOF",
          "echo $((cp src .git/config))",
          "echo $((1 + $(printf 'cp src .git/config')))",
          "env -S 'echo cp src .git/config'",
          "env --split-string='echo x > \"a > .git/config\"'",
          "sh -c 'echo \"a > .git/config\"'",
          'sh -c \'printf "%s" "cp src .git/config"\'',
          "sh -c 'echo x 2>&1'",
          "sh -c 'echo x > safe.cfg'",
          "sh -c 'echo '\\''$(cp src .git/config)'\\'''",
        ];
        for (const command of benign) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command } }, ctx),
            command,
          ).toBeUndefined();
        }
      });

      it("git config core.pager keeps its gate protection without becoming an H1 write", async () => {
        install();
        const { evaluateBashGated, isSafeBash } =
          await import("../permission-gate/index.js");
        expect(isSafeBash("git config core.pager")).toBe(false);
        expect(
          evaluateBashGated(
            "git config core.pager",
            undefined,
            undefined,
            projectCwd,
          ),
        ).toMatchObject({ kind: "ask" });
        const ctx = makeCtx();
        expect(
          await fire(
            {
              toolName: "bash",
              input: { command: "git config core.pager" },
            },
            ctx,
          ),
        ).toBeUndefined();
      });

      it(".env.example reports its .env base: an allow on <cwd>/.env lifts it", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "allow" });
        install();
        const ctx = makeCtx();
        expect(
          await fire(
            { toolName: "bash", input: { command: "echo x > .env.example" } },
            ctx,
          ),
        ).toBeUndefined();
      });

      it("relative, absolute and ~ targets resolve to the SAME policy key: one allow unblocks every spelling", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "allow" });
        install();
        for (const cmd of [
          "echo secret > .env",
          `echo secret > ${join(projectCwd, ".env")}`,
        ]) {
          const ctx = makeCtx();
          expect(
            await fire({ toolName: "bash", input: { command: cmd } }, ctx),
            cmd,
          ).toBeUndefined();
          expect(lastNotify(ctx), cmd).toContain("(security policy 'allow')");
        }
      });

      it("~ expansion resolves to the homedir key: an allow on it unblocks `> ~/.env`", async () => {
        const homeKey = resolve(homedir(), ".env");
        writeGlobalSecurityPaths({ [homeKey]: "allow" });
        install();
        const ctx = makeCtx();
        expect(
          await fire(
            { toolName: "bash", input: { command: "echo secret > ~/.env" } },
            ctx,
          ),
        ).toBeUndefined();
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          `Allowed bash write to ${homeKey} (security policy 'allow')`,
          "info",
        );
      });

      it("an 'allow' on one write target never weakens a second protected write in the same command", async () => {
        const keyPem = join(projectCwd, "key.pem");
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "allow" });
        install();
        const ctx = makeCtx();
        const result = await fire(
          {
            toolName: "bash",
            input: { command: `echo a > .env && echo b > ${keyPem}` },
          },
          ctx,
        );
        expect(result).toMatchObject({ block: true });
        expect(result.reason).toBe("Bash command writes to protected path");
      });
    });

    // ── (5) /insecure-session ─────────────────────────────────────────
    describe("/insecure-session", () => {
      const storeFile = () =>
        join(agentDir, "security-session", "session-1.json");
      const settingsFile = () => join(agentDir, "settings.json");

      it("four-positional form writes the four session fields and never touches settings files", async () => {
        install();
        const ctx = makeCtx();
        const handler = secCommands.get("insecure-session")!.handler;
        await handler("allow deny ask ask", ctx);
        expect(JSON.parse(readFileSync(storeFile(), "utf-8"))).toEqual({
          paths: "allow",
          prefixes: "deny",
          python: "ask",
          typescript: "ask",
        });
        expect(existsSync(settingsFile())).toBe(false); // settings untouched
        expect(lastNotify(ctx)).toContain(
          "paths=allow, prefixes=deny, python=ask, typescript=ask",
        );
      });

      it("a session 'paths' blanket beats a global per-path entry for the session (and only that session)", async () => {
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "allow" });
        install();
        const ctx = makeCtx();
        // positive control: the per-path allow lifts the hard block
        expect(
          await fire({ toolName: "write", input: { path: ".env" } }, ctx),
        ).toBeUndefined();
        // the session blanket (paths=deny) shadows it for THIS session
        await secCommands
          .get("insecure-session")!
          .handler("deny allow ask ask", ctx);
        const blocked = await fire(
          { toolName: "write", input: { path: ".env" } },
          ctx,
        );
        expect(blocked).toMatchObject({ block: true });
        expect(blocked.reason).toContain("security path policy 'deny'");
        // another session has no overrides → the global entry still applies
        const other = makeCtx({ sessionId: "session-2" });
        expect(
          await fire({ toolName: "write", input: { path: ".env" } }, other),
        ).toBeUndefined();
      });

      it("bad args → usage error + no state change (store and settings untouched)", async () => {
        install();
        const handler = secCommands.get("insecure-session")!.handler;
        for (const args of [
          "allow",
          "allow deny",
          "allow deny ask",
          "allow deny allow bogus",
          "all bogus",
        ]) {
          const ctx = makeCtx();
          await handler(args, ctx);
          expect(ctx.ui.notify, args).toHaveBeenCalledWith(
            expect.stringContaining("Usage: /insecure-session"),
            "error",
          );
        }
        expect(existsSync(storeFile())).toBe(false);
        expect(existsSync(settingsFile())).toBe(false);
      });

      it("no session id in the context → clean error (no crash, no state)", async () => {
        install();
        const noSessCtx: any = {
          cwd: projectCwd,
          hasUI: true,
          ui: { notify: vi.fn(), confirm: vi.fn() },
        };
        await expect(
          secCommands.get("insecure-session")!.handler("all allow", noSessCtx),
        ).resolves.toBeUndefined();
        expect(noSessCtx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining("no session id"),
          "error",
        );
        // bare status with no session id → clean notice, not an error
        const statusCtx: any = {
          cwd: projectCwd,
          hasUI: true,
          ui: { notify: vi.fn(), confirm: vi.fn() },
        };
        await secCommands.get("insecure-session")!.handler("", statusCtx);
        expect(statusCtx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining("no session id"),
          "info",
        );
      });

      it("session_shutdown clears the session's overrides", async () => {
        install();
        const ctx = makeCtx();
        await secCommands.get("insecure-session")!.handler("all deny", ctx);
        expect(existsSync(storeFile())).toBe(true);
        const shutdown = secHandlers.get("session_shutdown")![0];
        await shutdown({}, ctx);
        expect(existsSync(storeFile())).toBe(false);
      });
    });

    // ── Per-entry session overrides: the /insecure-session path|prefix
    // forms (session-scoped, never persisted, per-entry beats blanket) ──
    describe("/insecure-session per-entry forms (path / prefix)", () => {
      const storeFile = (sessionId = "session-1") =>
        join(agentDir, "security-session", `${sessionId}.json`);
      const insc = () =>
        secCommands.get("insecure-session")!.handler as (
          args: string,
          ctx: any,
        ) => Promise<void>;

      it("path form: set → store + status → default removes → second default is a clean no-op", async () => {
        install();
        const key = join(projectCwd, ".env");
        const ctx = makeCtx();
        await insc()("path .env allow", ctx);
        expect(lastNotify(ctx)).toContain(
          `path override ${key} = allow (this session only`,
        );
        // The store file holds a per-entry object, not a blanket string.
        expect(JSON.parse(readFileSync(storeFile(), "utf-8"))).toEqual({
          paths: { [key]: "allow" },
        });
        // Bare status lists the entry with the [session] marker.
        const statusCtx = makeCtx();
        await insc()("", statusCtx);
        expect(lastNotify(statusCtx)).toContain(
          `paths: ${key}=allow [session]`,
        );
        // default removes the entry (and the now-empty store file).
        const delCtx = makeCtx();
        await insc()("path .env default", delCtx);
        expect(lastNotify(delCtx)).toContain("removed (this session only");
        expect(existsSync(storeFile())).toBe(false);
        // A second default is a clean no-op (no crash, no state).
        const againCtx = makeCtx();
        await insc()("path .env default", againCtx);
        expect(lastNotify(againCtx)).toContain(
          "was not set (nothing to remove)",
        );
        expect(existsSync(storeFile())).toBe(false);
      });

      it("prefix form: set → store + status → default removes", async () => {
        install();
        const ctx = makeCtx();
        await insc()("prefix git ask", ctx);
        expect(lastNotify(ctx)).toContain(
          "prefix override git = ask (this session only",
        );
        expect(JSON.parse(readFileSync(storeFile(), "utf-8"))).toEqual({
          prefixes: { git: "ask" },
        });
        const statusCtx = makeCtx();
        await insc()("", statusCtx);
        expect(lastNotify(statusCtx)).toContain("prefixes: git=ask [session]");
        const delCtx = makeCtx();
        await insc()("prefix git default", delCtx);
        expect(lastNotify(delCtx)).toContain("removed (this session only");
        expect(existsSync(storeFile())).toBe(false);
      });

      it("relative and absolute path args key to the SAME store entry", async () => {
        install();
        await insc()("path .env allow", makeCtx());
        // Same normalized key → the relative entry is removed by the
        // absolute spelling.
        await insc()(`path ${join(projectCwd, ".env")} default`, makeCtx());
        expect(existsSync(storeFile())).toBe(false);
      });

      it("bad args → usage error + no state change", async () => {
        install();
        for (const args of [
          "path",
          "path .env",
          "path .env bogus",
          "path .env allow extra",
          "prefix",
          "prefix git",
          "prefix git bogus",
          "bogus .env allow",
        ]) {
          const ctx = makeCtx();
          await insc()(args, ctx);
          expect(ctx.ui.notify, args).toHaveBeenCalledWith(
            expect.stringContaining("Usage: /insecure-session"),
            "error",
          );
        }
        expect(existsSync(storeFile())).toBe(false);
      });

      it("no session id → clean error for the per-entry forms (no crash, no state)", async () => {
        install();
        const noSessCtx: any = {
          cwd: projectCwd,
          hasUI: true,
          ui: { notify: vi.fn(), confirm: vi.fn() },
        };
        await expect(
          insc()("path .env allow", noSessCtx),
        ).resolves.toBeUndefined();
        expect(noSessCtx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining("cannot set session overrides"),
          "error",
        );
      });

      it("session_shutdown clears per-entry entries (file gone)", async () => {
        install();
        const ctx = makeCtx();
        await insc()("path .env allow", ctx);
        await insc()("prefix git ask", ctx);
        expect(existsSync(storeFile())).toBe(true);
        const shutdown = secHandlers.get("session_shutdown")![0];
        await shutdown({}, ctx);
        expect(existsSync(storeFile())).toBe(false);
      });

      it("resolution: a session per-entry path allow beats a global deny for that path (and only that session)", async () => {
        install();
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "deny" });
        const ctx1 = makeCtx();
        await insc()("path .env allow", ctx1);
        const envFile = join(projectCwd, ".env");
        const r1 = await fire(
          { toolName: "write", input: { path: envFile } },
          ctx1,
        );
        expect(r1).toBeUndefined();
        expect(lastNotify(ctx1)).toContain("security policy 'allow'");
        // Another session has no per-entry override → the global deny holds.
        const ctx2 = makeCtx({ sessionId: "session-2" });
        const r2 = await fire(
          { toolName: "write", input: { path: envFile } },
          ctx2,
        );
        expect(r2).toMatchObject({ block: true });
        expect(r2!.reason).toContain("security path policy 'deny'");
      });

      it("resolution: a session per-entry prefix deny beats a global allow for that prefix (and only that session)", async () => {
        install();
        writeGlobalSecurityPrefixes({ global: { "make ": "allow" } });
        const ctx1 = makeCtx();
        await insc()("prefix make deny", ctx1);
        const r1 = await fire(
          { toolName: "bash", input: { command: "make test" } },
          ctx1,
        );
        expect(r1).toMatchObject({ block: true });
        expect(r1!.reason).toContain("security prefix policy 'deny'");
        // Another session has no per-entry override → the global allow
        // holds (no block, no destructive confirm for a benign command).
        const ctx2 = makeCtx({ sessionId: "session-2" });
        const r2 = await fire(
          { toolName: "bash", input: { command: "make test" } },
          ctx2,
        );
        expect(r2).toBeUndefined();
        expect(ctx2.ui.confirm).not.toHaveBeenCalled();
      });
    });

    // ── /security status: the built-in stock path layers are visible ──
    describe("/security status renders the built-in stock path layers", () => {
      it("shows both stock lists even with zero user entries", async () => {
        install();
        const ctx = makeCtx();
        await secCommands.get("security")!.handler("", ctx);
        const status = lastNotify(ctx);
        expect(status).toContain(
          "deny (built-in): .env, .dev.vars, node_modules/, .git/, *.pem|*.key, SSH keys, .ssh/, secrets.*, credentials*",
        );
        expect(status).toContain(
          "ask (built-in): package-lock.json, yarn.lock, pnpm-lock.yaml",
        );
        // The legacy 'no entries (stock protected-path behavior)' line is
        // replaced by the explicit stock lists.
        expect(status).not.toContain(
          "no entries (stock protected-path behavior)",
        );
      });

      it("lists session + user entries with their sources alongside the built-in layers", async () => {
        install();
        writeGlobalSecurityPaths({ [join(projectCwd, ".env")]: "deny" });
        // session-1 gets a per-path allow; the /security status (same
        // session) must show it with the [session] marker.
        await secCommands
          .get("insecure-session")!
          .handler("path .env allow", makeCtx());
        const ctx = makeCtx();
        await secCommands.get("security")!.handler("", ctx);
        const status = lastNotify(ctx);
        const key = join(projectCwd, ".env");
        expect(status).toContain(`"${key}" = allow [session]`);
        expect(status).toContain(`"${key}" = deny [global]`);
        expect(status).toContain("deny (built-in)");
      });

      it("renders exact approvals as allow while retaining the ordinary deny policy", async () => {
        install();
        writeSecuritySessionOverrides("session-1", {
          prefixes: { "sleep 0": "deny" },
          exactPrefixes: { "sleep 0": true },
        });
        const statusCtx = makeCtx();
        await secCommands.get("security")!.handler("", statusCtx);
        const status = lastNotify(statusCtx);
        expect(status).toContain('"sleep 0" = deny [session]');
        expect(status).toContain(
          '"sleep 0" = allow [session, exact; ordinary=deny]',
        );
      });

      it("surfaces a pending legacy bash_allow key instead of silently omitting its entries", async () => {
        install();
        // A failed migration write leaves the legacy key WITHOUT a
        // security namespace — the gate still serves its entries, and so
        // must the status line.
        writeFileSync(
          join(agentDir, "settings.json"),
          JSON.stringify({ little_coder: { bash_allow: ["make "] } }),
        );
        const ctx = makeCtx();
        await secCommands.get("security")!.handler("", ctx);
        expect(lastNotify(ctx)).toContain(
          "legacy bash_allow key in your global settings (migration write failed — its entries are still served)",
        );
      });
    });

    describe("symlink write-target canonicalization", () => {
      function makeAlias() {
        const outside = mkdtempSync(join(tmpdir(), "sec-outside-"));
        const gitDir = join(outside, ".git");
        mkdirSync(gitDir, { recursive: true });
        symlinkSync(gitDir, join(projectCwd, "link"));
        return { outside, gitDir };
      }

      it("protects shell writes through aliases and applies canonical path policies", async () => {
        const { outside, gitDir } = makeAlias();
        try {
          install();
          for (const command of [
            "echo x > link/config",
            "cp src link/config",
            "cp .env link/..",
            "tee link/config",
            'echo x > "$PWD/link/config"',
            "echo x > $(printf link)/config",
          ]) {
            const ctx = makeCtx({ hasUI: false });
            expect(
              await fire({ toolName: "bash", input: { command } }, ctx),
              command,
            ).toMatchObject({ block: true });
          }

          writeGlobalSecurityPaths({
            [join(gitDir, "config")]: "allow",
          });
          const allowedCtx = makeCtx();
          expect(
            await fire(
              {
                toolName: "bash",
                input: { command: "echo x > link/config" },
              },
              allowedCtx,
            ),
          ).toBeUndefined();
          expect(lastNotify(allowedCtx)).toContain(join(gitDir, "config"));

          // link/../config resolves to outside/config, not to the lexical
          // projectCwd/config.  Its explicit deny must survive the scanner's
          // initial protected-path filter.
          writeGlobalSecurityPaths({
            [join(outside, "config")]: "deny",
          });
          for (const toolName of ["bash", "dangerous_tool"] as const) {
            const ctx = makeCtx({ hasUI: false });
            expect(
              await fire(
                {
                  toolName,
                  input: { command: "echo x > link/../config" },
                },
                ctx,
              ),
            ).toMatchObject({ block: true });
          }
          expect(
            await fire(
              {
                toolName: "bash",
                input: { command: "cp config link/.." },
              },
              makeCtx({ hasUI: false }),
            ),
          ).toMatchObject({ block: true });
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("blocks exact canonical node_modules and .ssh directory aliases", async () => {
        const outside = mkdtempSync(join(tmpdir(), "sec-outside-"));
        const nodeModules = join(outside, "node_modules");
        const ssh = join(outside, ".ssh");
        mkdirSync(nodeModules);
        mkdirSync(ssh);
        symlinkSync(nodeModules, join(projectCwd, "nm"));
        symlinkSync(ssh, join(projectCwd, "ssh"));
        try {
          install();
          for (const [toolName, alias] of [
            ["write", "nm"],
            ["edit", "ssh"],
            ["delete", "nm"],
          ] as const) {
            expect(
              await fire(
                { toolName, input: { path: alias } },
                makeCtx({ hasUI: false }),
              ),
              `${toolName} ${alias}`,
            ).toMatchObject({ block: true });
          }
          for (const alias of ["nm", "ssh"]) {
            expect(
              await fire(
                {
                  toolName: "bash",
                  input: { command: `echo x > ${alias}` },
                },
                makeCtx({ hasUI: false }),
              ),
              alias,
            ).toMatchObject({ block: true });
          }
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("fails closed for glob, option, escape, and dynamic shell forms", async () => {
        const { outside } = makeAlias();
        const source = join(projectCwd, "src");
        writeFileSync(source, "x");
        try {
          install();
          for (const command of [
            "cp src */config",
            "cp src {safe,link}",
            "cp * link/..",
            "cp -at .git src",
            "cp -rt .git src",
            "cp -at.git src",
            "cp --target-d .git src",
            "cp --t link src",
            "cp --t=link src",
            "cp src link/config --suf .bak",
            "cp src .git/config --su .bak",
            "cp src .git/config --sparse always",
            "mv --exchange .git/config safe.cfg",
            "cp --parents ../.git/config .",
            "OPTS='-t link'; cp ${OPTS} src",
            "OPTS='-t .git'; cp ${OPTS}/ src",
            "DIR='arget-directory=.git'; cp --t${DIR} src",
            "cp src {safe{x},link}",
            "cp src $'\\x2egit/config'",
            "cp src $'\\056git/config'",
            "cp src $'link\\u002fconfig'",
            "cp src $'link\\U0000002fconfig'",
            "cp src ~+/link/config",
            "${CMD:-cp} src link/config",
            "$(printf cp) src link/config",
            "SCRIPT='cp src link/config'; sh -c \"$SCRIPT\"",
            "sh -c \"$(printf 'cp src link/config')\"",
            'eval "$SCRIPT"',
            'env -S "$SCRIPT"',
            "echo ${X:-$(cp src link/config)}",
            "ARGS='FOO cp src link/config'; env -u ${ARGS}",
            "bash -o noclobber -c 'cp src link/config'",
            "bash -c '-s' 'cp src .git/config'",
            "bash -c '--' 'cp src .git/config'",
            "bash -c '-O' 'extglob' 'cp src .git/config'",
            "OPT=-c; sh ${OPT} 'cp src link/config'",
            "echo `printf '%s' \\`cp src link/config\\`",
            "echo $(case x in x) cp src link/config;; esac)",
            "echo $(case x in x) cp src .git/config;& esac)",
            String.raw`echo $(printf '%s' $'a\')b'; cp src .git/config)`,
            "cp src @(missing|link)",
            "bash -O extglob -c 'echo @($(cp src .git/config))'",
            "bash -O extglob -c 'echo @(`cp src .git/config`)'",
            "env env cp src .git/config",
            "command env cp src .git/config",
            "nohup env cp src .git/config",
            "timeout 5 env cp src .git/config",
            "builtin eval 'cp src link/config'",
            "sh <(printf 'cp src link/config')",
            "sh <(echo 'cp src link/config')",
            "sh <(echo -n 'cp src .git/config')",
            "sh <(printf '%s\\n' 'echo ok' 'cp src .git/config')",
            "sh <(echo 'cp src .git/config' | cat)",
            "sh <(printf 'echo ok\\ncp src .git/config')",
            "sh <<'EOF'\ncp src link/config\nEOF",
            "bash <<EOF\ncp src link/config\nEOF",
            "cat <<$EOF\n$(cp src link/config)\n$EOF\ncp src link/config",
            "cat <<'~'\ntext\n~\necho x > link/config",
            "cat <<$'\\u0045OF'\ntext\nEOF\necho x > link/config",
            "cat <<$'EOF\\u000d'\nbody\nEOF\r\necho x > .git/config",
          ]) {
            expect(
              await fire(
                { toolName: "bash", input: { command } },
                makeCtx({ hasUI: false }),
              ),
              command,
            ).toMatchObject({ block: true });
          }
        } finally {
          rmSync(source, { force: true });
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("checks tilde directory destinations but preserves quoted tildes", async () => {
        const { outside, gitDir } = makeAlias();
        const home = mkdtempSync(join(tmpdir(), "sec-home-"));
        const safe = join(outside, "safe");
        const literalHome = join(projectCwd, "~");
        const literalPlus = join(projectCwd, "~+");
        const assignmentHome = join(projectCwd, `FOO=${home}`);
        const source = join(projectCwd, "src");
        mkdirSync(safe);
        mkdirSync(literalHome);
        mkdirSync(literalPlus);
        mkdirSync(assignmentHome, { recursive: true });
        writeFileSync(source, "x");
        symlinkSync(safe, join(home, "link"));
        symlinkSync(gitDir, join(literalHome, "link"));
        symlinkSync(gitDir, join(literalPlus, "link"));
        symlinkSync(gitDir, join(assignmentHome, "link"));
        const previousHome = process.env.HOME;
        process.env.HOME = home;
        try {
          install();
          for (const command of [
            "cp .env ~/link",
            "cp .env ~/link/..",
            "cp src '~/link/config'",
            "cp src ''~/link/config",
            "echo x > ~+''/link/config",
            "echo x > ~\\+/link/config",
            "echo x > ~''/link/config",
            "echo x > FOO=~/link/config",
          ]) {
            expect(
              await fire(
                { toolName: "bash", input: { command } },
                makeCtx({ hasUI: false }),
              ),
              command,
            ).toMatchObject({ block: true });
          }
        } finally {
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
          rmSync(home, { recursive: true, force: true });
          rmSync(literalHome, { recursive: true, force: true });
          rmSync(literalPlus, { recursive: true, force: true });
          rmSync(join(projectCwd, "FOO="), { recursive: true, force: true });
          rmSync(source, { force: true });
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("honors cd and env -C when canonicalizing shell aliases", async () => {
        const target = join(projectCwd, "target-cwd");
        const targetGit = join(target, ".git");
        const targetAlias = join(target, "alias");
        const originalAlias = join(projectCwd, "alias");
        mkdirSync(targetGit, { recursive: true });
        mkdirSync(originalAlias, { recursive: true });
        symlinkSync(targetGit, targetAlias);
        writeFileSync(join(target, "src"), "x");
        try {
          install();
          for (const command of [
            `cd "${target}"; echo x > alias/config`,
            `env -C "${target}" cp src alias/config`,
            `env --chdir="${target}" cp src alias/config`,
            `env -C"${target}" cp src alias/config`,
            `DIR="${target}"; env -C\${DIR} cp src alias/config`,
            `DIR="${target}"; cd "\${DIR}"; echo x > alias/config`,
          ]) {
            expect(
              await fire(
                { toolName: "bash", input: { command } },
                makeCtx({ hasUI: false }),
              ),
              command,
            ).toMatchObject({ block: true });
          }
        } finally {
          rmSync(target, { recursive: true, force: true });
          rmSync(originalAlias, { recursive: true, force: true });
        }
      });

      it("fails closed when a symlink loop prevents canonicalization", async () => {
        const { outside, gitDir } = makeAlias();
        symlinkSync("loop", join(gitDir, "loop"));
        try {
          install();
          for (const toolName of ["write", "edit", "delete"] as const) {
            expect(
              await fire(
                {
                  toolName,
                  input: { path: "link/loop/../config" },
                },
                makeCtx({ hasUI: false }),
              ),
              toolName,
            ).toMatchObject({ block: true });
          }
          for (const toolName of ["bash", "dangerous_tool"] as const) {
            expect(
              await fire(
                {
                  toolName,
                  input: { command: "echo x > link/loop/../config" },
                },
                makeCtx({ hasUI: false }),
              ),
              toolName,
            ).toMatchObject({ block: true });
          }
        } finally {
          rmSync(join(projectCwd, "link"), { force: true });
          rmSync(join(gitDir, "loop"), { force: true });
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("canonicalizes write, edit and delete targets before all checks", async () => {
        const { outside, gitDir } = makeAlias();
        try {
          install();
          for (const toolName of ["write", "edit", "delete"] as const) {
            const ctx = makeCtx({ hasUI: false });
            expect(
              await fire({ toolName, input: { path: "link/config" } }, ctx),
              toolName,
            ).toMatchObject({ block: true });
          }

          writeGlobalSecurityPaths({
            [join(outside, "config")]: "deny",
          });
          for (const toolName of ["write", "edit", "delete"] as const) {
            const result = await fire(
              { toolName, input: { path: "link/../config" } },
              makeCtx({ hasUI: false }),
            );
            expect(result, toolName).toMatchObject({ block: true });
            expect(result?.reason, toolName).toContain(
              "security path policy 'deny'",
            );
          }

          writeGlobalSecurityPaths({
            [join(gitDir, "config")]: "allow",
          });
          for (const toolName of ["write", "edit", "delete"] as const) {
            const ctx = makeCtx();
            expect(
              await fire({ toolName, input: { path: "link/config" } }, ctx),
              toolName,
            ).toBeUndefined();
            expect(lastNotify(ctx), toolName).toContain(
              "(security policy 'allow')",
            );
          }
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });
    });

    // ── write-side commands: /security-prefix + /security-path ────────
    describe("write-side commands (/security-prefix, /security-path)", () => {
      const readGlobal = (): any =>
        JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
      const readProject = (): any =>
        JSON.parse(
          readFileSync(join(projectCwd, ".pi", "settings.json"), "utf-8"),
        );
      const globalSettingsPath = () => join(agentDir, "settings.json");
      // pi's trust store: a flat map of canonical (realpath) dir → trust.
      const writeTrustStore = (trusted: boolean) =>
        writeFileSync(
          join(agentDir, "trust.json"),
          JSON.stringify({ [realpathSync(projectCwd)]: trusted }),
        );
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      describe("/security-prefix (updatePrefixPolicy)", () => {
        it("defaults to the CURRENT repo's key in the global file (all-allow scope → array form)", async () => {
          install();
          const ctx = makeCtx();
          await secCommands.get("security-prefix")!.handler("git allow", ctx);
          expect(lastNotify(ctx)).toContain("= allow (saved to");
          const prefixes = readGlobal().little_coder.security.prefixes;
          const repoKey = realpathSync(projectCwd);
          expect(Object.keys(prefixes)).toEqual([repoKey]);
          expect(prefixes[repoKey]).toEqual(["git "]);
        });

        it("--global writes the shared 'global' key (plain array when all-allow)", async () => {
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-prefix")!
            .handler("ls allow --global", ctx);
          const prefixes = readGlobal().little_coder.security.prefixes;
          // No repo keys at all → the whole doc collapses to the array.
          expect(prefixes).toEqual(["ls "]);
        });

        it("a non-allow policy forces the object form of the scope", async () => {
          install();
          const ctx = makeCtx();
          await secCommands.get("security-prefix")!.handler("rm deny", ctx);
          const prefixes = readGlobal().little_coder.security.prefixes;
          const repoKey = realpathSync(projectCwd);
          expect(prefixes).toEqual({ [repoKey]: { "rm ": "deny" } });
        });

        it("preserves unrelated scopes (data preservation across the round-trip)", async () => {
          const repoKey = realpathSync(projectCwd);
          writeGlobalSecurityPrefixes({
            global: ["ls "],
            [repoKey]: { "old ": "deny" },
          });
          install();
          const ctx = makeCtx();
          await secCommands.get("security-prefix")!.handler("git allow", ctx);
          const prefixes = readGlobal().little_coder.security.prefixes;
          expect(prefixes.global).toEqual(["ls "]);
          expect(prefixes[repoKey]).toEqual({
            "old ": "deny",
            "git ": "allow",
          });
        });

        it("'default' removes the entry and prunes the emptied repo scope (doc collapses to [])", async () => {
          const repoKey = realpathSync(projectCwd);
          writeGlobalSecurityPrefixes({ [repoKey]: ["git "] });
          install();
          const ctx = makeCtx();
          await secCommands.get("security-prefix")!.handler("git default", ctx);
          expect(lastNotify(ctx)).toContain("removed");
          expect(readGlobal().little_coder.security.prefixes).toEqual([]);
          // A second removal: nothing to remove, and the file is left
          // byte-identical (no-op).
          const before = readFileSync(globalSettingsPath(), "utf-8");
          const ctx2 = makeCtx();
          await secCommands
            .get("security-prefix")!
            .handler("git default", ctx2);
          expect(lastNotify(ctx2)).toContain("nothing to remove");
          expect(readFileSync(globalSettingsPath(), "utf-8")).toBe(before);
        });

        it("re-asserting the same policy is a no-op that preserves the file's mtime", async () => {
          install();
          const ctx = makeCtx();
          await secCommands.get("security-prefix")!.handler("git allow", ctx);
          const first = statSync(globalSettingsPath()).mtimeMs;
          await sleep(25);
          const ctx2 = makeCtx();
          await secCommands.get("security-prefix")!.handler("git allow", ctx2);
          expect(lastNotify(ctx2)).toContain("already");
          expect(statSync(globalSettingsPath()).mtimeMs).toBe(first);
        });

        it("strips one pair of surrounding quotes and forces the word-boundary space", async () => {
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-prefix")!
            .handler('"make" allow', ctx);
          expect(lastNotify(ctx)).toContain("(surrounding quotes removed)");
          const prefixes = readGlobal().little_coder.security.prefixes;
          expect(Object.values(prefixes)).toEqual([["make "]]);
        });

        it("bad args → usage error, no file touched", async () => {
          install();
          for (const args of ["git", "git bogus", "git allow extra"]) {
            const ctx = makeCtx();
            await secCommands.get("security-prefix")!.handler(args, ctx);
            expect(ctx.ui.notify, args).toHaveBeenCalledWith(
              expect.stringContaining("Usage: /security-prefix"),
              "error",
            );
          }
          expect(existsSync(globalSettingsPath())).toBe(false);
        });

        it("persist failure → error notice, no crash", async () => {
          // A settings.json that is a JSON array is not a writable object.
          writeFileSync(globalSettingsPath(), "[]");
          install();
          const ctx = makeCtx();
          await secCommands.get("security-prefix")!.handler("git allow", ctx);
          expect(ctx.ui.notify).toHaveBeenCalledWith(
            expect.stringContaining("failed to persist prefix policy"),
            "error",
          );
        });
      });

      describe("/security-path (updatePathPolicy)", () => {
        const absNote = () => join(projectCwd, "notes.txt");

        it("untrusted project → the GLOBAL file, keyed by the normalized path", async () => {
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-path")!
            .handler("notes.txt deny", ctx);
          expect(lastNotify(ctx)).toContain("your global settings");
          const paths = readGlobal().little_coder.security.paths;
          expect(paths).toEqual({ [absNote()]: "deny" });
        });

        it("trusted project (no --global) → the PROJECT's .pi/settings.json", async () => {
          writeTrustStore(true);
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-path")!
            .handler("notes.txt allow", ctx);
          expect(lastNotify(ctx)).toContain("this repo's .pi/settings.json");
          const paths = readProject().little_coder.security.paths;
          expect(paths).toEqual({ [absNote()]: "allow" });
          expect(existsSync(globalSettingsPath())).toBe(false);
        });

        it("trusted project + --global → the GLOBAL file", async () => {
          writeTrustStore(true);
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-path")!
            .handler("notes.txt deny --global", ctx);
          expect(lastNotify(ctx)).toContain("your global settings");
          const paths = readGlobal().little_coder.security.paths;
          expect(paths).toEqual({ [absNote()]: "deny" });
          expect(existsSync(join(projectCwd, ".pi", "settings.json"))).toBe(
            false,
          );
        });

        it("'default' removes the entry and prunes the emptied containers", async () => {
          writeGlobalSecurityPaths({ [absNote()]: "deny" });
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-path")!
            .handler(`${absNote()} default`, ctx);
          expect(lastNotify(ctx)).toContain("removed");
          const doc = readGlobal();
          expect(doc.little_coder.security).toBeUndefined();
          // Second removal: "nothing to remove", file untouched.
          const before = readFileSync(globalSettingsPath(), "utf-8");
          const ctx2 = makeCtx();
          await secCommands
            .get("security-path")!
            .handler(`${absNote()} default`, ctx2);
          expect(lastNotify(ctx2)).toContain("nothing to remove");
          expect(readFileSync(globalSettingsPath(), "utf-8")).toBe(before);
        });

        it("re-asserting the same policy preserves the file's mtime (no-op)", async () => {
          install();
          const ctx = makeCtx();
          await secCommands
            .get("security-path")!
            .handler("notes.txt deny", ctx);
          const first = statSync(globalSettingsPath()).mtimeMs;
          await sleep(25);
          const ctx2 = makeCtx();
          await secCommands
            .get("security-path")!
            .handler("notes.txt deny", ctx2);
          expect(lastNotify(ctx2)).toContain("already");
          expect(statSync(globalSettingsPath()).mtimeMs).toBe(first);
        });

        it("bad args → usage error, no file touched", async () => {
          install();
          for (const args of ["notes.txt", "notes.txt bogus"]) {
            const ctx = makeCtx();
            await secCommands.get("security-path")!.handler(args, ctx);
            expect(ctx.ui.notify, args).toHaveBeenCalledWith(
              expect.stringContaining("Usage: /security-path"),
              "error",
            );
          }
          expect(existsSync(globalSettingsPath())).toBe(false);
        });
      });
    });
  });
});
