import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { harnessIntervention } from "../_shared/intervention.ts";

import { normalizeWritePath } from "../_shared/normalize-write-path.ts";

// pathKey (NOT _shared/get-tool-path.ts): unlike the gate sites, this
// caller needs the KEY NAME as well as the value — it mutates the key the
// model actually sent in place (`input[key] = resolved`) so the rewritten
// path is validated under the same key. getToolPath only returns the
// value, so the dual-key read stays here deliberately.

function pathKey(
  input: Record<string, unknown>,
): "path" | "file_path" | undefined {
  if (typeof input.path === "string") return "path";
  if (typeof input.file_path === "string") return "file_path";
  return undefined;
}

function editRecipe(resolved: string): string {
  return (
    `Write refused — ${resolved} already exists.\n` +
    `\n` +
    `Write is for creating NEW files only. To change an existing file, use edit:\n` +
    `  {"name": "edit", "input": {"path": "${resolved}", ` +
    `"edits": [{"oldText": "<exact text currently in the file>", ` +
    `"newText": "<replacement text>"}]}}\n` +
    `\n` +
    `If you do not already know the file's current content, read it first to get the ` +
    `exact text for oldText. Include enough surrounding context (2-3 lines) to ` +
    `make oldText unique in the file.\n` +
    `\n` +
    `For multiple changes, pass multiple entries in edits[] — one per location. Do NOT ` +
    `retry Write; it will be refused again.`
  );
}

// Port of tools.py::_write's guard. The whitepaper's benchmark result depends
// on Write refusing whole-file rewrites of existing files (fires on ~57% of
// Polyglot exercises). The earlier implementation registered a custom `write`
// tool, but pi's built-in write shadows it; enforce the guard on `tool_call`
// instead so it applies regardless of which write implementation executes.
export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (String((event as any).toolName ?? "").toLowerCase() !== "write") return;
    const input = ((event as any).input ?? {}) as Record<string, unknown>;
    const key = pathKey(input);
    if (!key) return;

    const { path: resolved } = normalizeWritePath(String(input[key]), ctx.cwd);
    input[key] = resolved;

    if (!existsSync(resolved)) return;

    harnessIntervention(
      ctx,
      "small models can't rewrite whole files — redirected the model to edit.",
    );
    return { block: true, reason: editRecipe(resolved) };
  });
}
