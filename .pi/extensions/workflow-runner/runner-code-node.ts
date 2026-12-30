/** Async-safe execution of one user-authored workflow code node. */

import { runCodeNode, type CodeNodeCtx } from "./code-sandbox.js";
import { errMessage, type NodeValue } from "./runner-utils.js";

export interface CodeNodeExec {
  args: Record<string, string>;
  settings: { codeNodeTimeoutMs: number };
}
export interface CodeNodeDef {
  type?: string;
  code?: string;
}
export interface CodeNodeMap {
  item: string;
  index: number;
  count: number;
}
export interface CodeNodeExecResult {
  ok: boolean;
  value?: NodeValue;
  error?: string;
}

export async function execCode(
  exec: CodeNodeExec,
  def: CodeNodeDef,
  inputs: Record<string, NodeValue>,
  map: { item: string; index: number; count: number } | undefined,
): Promise<CodeNodeExecResult> {
  const codeCtx: CodeNodeCtx = {
    inputs: inputs as Record<string, string | string[]>,
    args: exec.args,
  };
  if (map) {
    codeCtx.item = map.item;
    codeCtx.index = map.index;
    codeCtx.count = map.count;
  }
  try {
    // runCodeNode normally returns synchronously. Awaiting here also keeps the
    // runner safe if a sandbox implementation ever returns a Promise result;
    // a rejection is a node failure, never an executeWorkflow rejection.
    const r = await runCodeNode(
      def.code ?? "",
      codeCtx,
      exec.settings.codeNodeTimeoutMs,
    );
    return r.ok
      ? { ok: true, value: r.value as NodeValue }
      : { ok: false, error: r.error };
  } catch (err) {
    return { ok: false, error: errMessage(err) };
  }
}
