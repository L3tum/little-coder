// Source: https://github.com/michalvavra/agents/blob/main/agents/pi/extensions/security.ts
// Integrated for little-coder; keep this source marker for future updates.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { getToolPath } from "../_shared/get-tool-path.ts";

/**
 * Comprehensive security hook:
 * - Blocks dangerous bash commands (rm -rf, sudo, chmod 777, etc.)
 * - Protects sensitive paths from writes (.env, node_modules, .git, keys)
 */
export default function (pi: ExtensionAPI) {
  const dangerousCommands = [
    { pattern: /\brm\s+(-[^\s]*[rR]|--recursive)/, desc: "recursive delete" },
    {
      pattern: /\bfind\s+[^;&|]*-\s*(?:delete|ok|exec(?:dir)?)\b/,
      desc: "find destructive (-delete/-ok/-exec)",
    },
    { pattern: /\bsudo\b/, desc: "sudo command" },
    { pattern: /\b(chmod|chown)\b.*777/, desc: "dangerous permissions" },
    { pattern: /\bmkfs\b/, desc: "filesystem format" },
    { pattern: /\bdd\b.*\bof=\/dev\//, desc: "raw device write" },
    { pattern: />\s*\/dev\/sd[a-z]/, desc: "raw device overwrite" },
    { pattern: /\bkill\s+-9\s+-1\b/, desc: "kill all processes" },
    {
      // GNU sed's `e` flag on a substitution executes the replacement text as
      // a shell command (sed 's/pat/repl/e' file) — a command-execution
      // vector that the permission-gate's `sed ` safe prefix would otherwise
      // auto-approve. The s command is s<delim>pat<delim>repl<delim>flags; the
      // backreference keeps the delimiter consistent (/, |, #, …). Two
      // constraints keep this from false-positiving on ordinary commands:
      // the delimiter must be a non-word char (a letter delimiter would let
      // `sed -n '1600,1720p' src/server/delta.rs` match, with `r` "delimiting"
      // inside the path), and the `e` must sit in the flag run directly after
      // the third delimiter, not anywhere later in the token (e.g. an `e` in
      // a filename glued to the closing quote). BSD sed (macOS default) has
      // no `e` flag, so there this is a conservative prompt for a harmless
      // command.
      pattern:
        /\bsed\b[^;&|`$<>]*\bs([^\w\s;&])[^\s;|]*\1[^\s;|]*\1[a-z]*e[a-z]*/,
      desc: "sed substitution with the 'e' flag (executes replacement as shell command)",
    },
    { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, desc: "fork bomb" },
    {
      pattern: /\bgit\s+clean\s+[^;&|]*-[^;&|]*[df]/,
      desc: "destructive git clean",
    },
    { pattern: /\bgit\s+reset\s+--hard\b/, desc: "destructive git reset" },
    { pattern: /\bgit\s+push\b[^;&|]*\s(?:--force|-f)\b/, desc: "force push" },
  ];

  const protectedPaths = [
    { pattern: /(^|\/)\.env($|\.(?!example$))/, desc: "environment file" },
    { pattern: /(^|\/)\.dev\.vars($|\.[^/]+$)/, desc: "dev vars file" },
    { pattern: /(^|\/)node_modules\//, desc: "node_modules" },
    { pattern: /^\.git\/|\/\.git\//, desc: "git directory" },
    { pattern: /\.pem$|\.key$/, desc: "private key file" },
    {
      pattern: /(^|\/)id_rsa$|(^|\/)id_ed25519$|(^|\/)id_ecdsa$/,
      desc: "SSH key",
    },
    { pattern: /(^|\/)\.ssh\//, desc: ".ssh directory" },
    { pattern: /(^|\/)secrets?\.(json|ya?ml|toml)$/i, desc: "secrets file" },
    { pattern: /(^|\/)credentials/i, desc: "credentials file" },
  ];

  const softProtectedPaths = [
    { pattern: /package-lock\.json$/, desc: "package-lock.json" },
    { pattern: /yarn\.lock$/, desc: "yarn.lock" },
    { pattern: /pnpm-lock\.yaml$/, desc: "pnpm-lock.yaml" },
  ];

  // Expanded character class: also exclude quotes, backtick, and $ to prevent
  // quoting bypasses like: echo x > '.env'  or  echo x > "$HOME/.env"
  const PROTECTED_CHAR = String.raw`[^\s;&|<>'"` + "`$]";
  const protectedShellPath =
    String.raw`(?:\.\/)?(?:` +
    PROTECTED_CHAR +
    `*\/)?(?:\.env(?:\.(?!example\b)` +
    PROTECTED_CHAR +
    `+)?|\.dev\.vars(?:\.` +
    PROTECTED_CHAR +
    `+)?|` +
    PROTECTED_CHAR +
    `+\.(?:pem|key))`;
  const dangerousBashWrites = [
    new RegExp(
      String.raw`(?:>|>>|1>|2>|&>|tee\s+(?:-[a-zA-Z]+\s+)*)\s*(?:${protectedShellPath}|[\"']\.env\b` +
        PROTECTED_CHAR +
        `*[\"']|[\"']` +
        PROTECTED_CHAR +
        `+\.(?:pem|key)[\"'])`,
    ),
    new RegExp(
      String.raw`\b(?:cp|mv)\b[^;&|]*\s(?:${protectedShellPath}|[\"']\.env\b` +
        PROTECTED_CHAR +
        `*[\"']|[\"']` +
        PROTECTED_CHAR +
        `+\.(?:pem|key)[\"'])(?:\s|$)`,
    ),
    new RegExp(
      String.raw`\bcat\b[^;&|]*(?:>|>>)\s*(?:${protectedShellPath}|[\"']\.env\b` +
        PROTECTED_CHAR +
        `*[\"']|[\"']` +
        PROTECTED_CHAR +
        `+\.(?:pem|key)[\"'])`,
    ),
  ];

  /**
   * The shell-command checks (dangerous command patterns + the
   * unconditional protected-path write block) applied to ANY channel that
   * runs shell commands: the `bash` tool AND the gate's `dangerous_tool`
   * execution channel (same `command` input field). Both are unconditional
   * — the dangerous_tool's own user confirmation does NOT weaken the
   * protected-path block (H1: an approved `dangerous_tool { command:
   * "echo x > .env" }` would otherwise route around it).
   *
   * @param {"bash" | "dangerous_tool"} toolName
   */
  const checkShellCommand = async (
    toolName: "bash" | "dangerous_tool",
    command: string,
    ctx: ExtensionContext,
  ) => {
    for (const { pattern, desc } of dangerousCommands) {
      if (pattern.test(command)) {
        if (!ctx.hasUI)
          return {
            block: true,
            reason: `Blocked ${desc} (no UI to confirm)`,
          };
        const ok = await ctx.ui.confirm(
          `Dangerous command: ${desc}`,
          command,
        );
        if (!ok) return { block: true, reason: `Blocked ${desc} by user` };
        break;
      }
    }
    for (const pattern of dangerousBashWrites) {
      if (pattern.test(command)) {
        if (ctx.hasUI)
          ctx.ui.notify(`Blocked ${toolName} write to protected path`, "warning");
        return {
          block: true,
          reason: "Bash command writes to protected path",
        };
      }
    }
    return undefined;
  };

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "bash" || event.toolName === "dangerous_tool") {
      const input = event.input as { command?: unknown };
      const command = typeof input?.command === "string" ? input.command : "";
      if (command === "") return undefined;
      return await checkShellCommand(
        event.toolName as "bash" | "dangerous_tool",
        command,
        ctx,
      );
    }

    if (
      event.toolName === "write" ||
      event.toolName === "edit" ||
      event.toolName === "delete"
    ) {
      // delete is gated here like write/edit so .env/keys/.git stay
      // un-removable: a session-tracked scratch file is NOT automatically
      // safe to delete — protected paths win in every mode.
      //
      // Per-tool verbs: user-facing lines name the actual operation
      // (previously `edit` reported "write" and the confirm dialog said
      // "Modifying" even for delete).
      //
      // The `if` above already narrowed toolName to exactly this set, so
      // the verb IS toolName — no mapping needed (the former ternary
      // chain was redundant). Pinned by security.test.ts.
      const verb = event.toolName;
      const confirmTitle = verb === "delete" ? "Deleting" : "Modifying";
      const input = event.input as Record<string, unknown>;
      const rawPath = getToolPath(input);
      if (!rawPath) return undefined;
      const filePath = path.normalize(rawPath);
      for (const { pattern, desc } of protectedPaths) {
        if (pattern.test(filePath)) {
          if (ctx.hasUI)
            ctx.ui.notify(`Blocked ${verb} to ${desc}: ${filePath}`, "warning");
          return { block: true, reason: `Protected path: ${desc}` };
        }
      }
      for (const { pattern, desc } of softProtectedPaths) {
        if (pattern.test(filePath)) {
          if (!ctx.hasUI)
            return { block: true, reason: `Protected path (no UI): ${desc}` };
          const ok = await ctx.ui.confirm(
            `${confirmTitle} ${desc}`,
            `Are you sure you want to ${verb === "delete" ? "delete" : "modify"} ${filePath}?`,
          );
          if (!ok)
            return { block: true, reason: `User blocked ${verb} to ${desc}` };
          break;
        }
      }
    }
    return undefined;
  });
}
