import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasImageContent, sanitizeMessages, sanitizeText } from "./sanitize.ts";
import { parseBoolean } from "../_shared/parse-boolean.ts";

/**
 * mm-placeholder-guard
 *
 * Prevents self-hosted VLM servers (SGLang, …) from failing requests when
 * the prompt text contains the model's image-token string verbatim (e.g.
 * `<image>` in code discussions). See ./sanitize.ts for the full rationale.
 *
 * Two hooks:
 *   - before_agent_start: sanitize the assembled system prompt (it renders
 *     into the server prompt on every request of the turn).
 *   - context: per-LLM-call message view — sanitized ONLY when the request
 *     actually carries an image content block, so text-only requests are
 *     never touched and the stored session transcript keeps its original
 *     text (both hooks operate on per-request views, not session storage).
 *
 * Opt out with LITTLE_CODER_NO_MM_PLACEHOLDER_GUARD=1.
 */

const DISABLED =
  parseBoolean(process.env.LITTLE_CODER_NO_MM_PLACEHOLDER_GUARD) === true;

export default function (pi: ExtensionAPI): void {
  if (DISABLED) return;

  let warned = false;
  const note = (where: string, count: number): void => {
    if (warned) return;
    warned = true;
    console.error(
      `[mm-placeholder-guard] neutralized ${count} VLM placeholder token(s) in ${where} ` +
        `(server image-token collision guard; set LITTLE_CODER_NO_MM_PLACEHOLDER_GUARD=1 to disable)`,
    );
  };

  pi.on("before_agent_start", (event) => {
    const sys = event.systemPrompt;
    if (typeof sys !== "string" || sys.indexOf("<") === -1) return undefined;
    const r = sanitizeText(sys);
    if (r.count === 0) return undefined;
    note("system prompt", r.count);
    return { systemPrompt: r.text };
  });

  pi.on("context", (event) => {
    const messages = event.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    // The crash requires BOTH a literal placeholder in the text AND media in
    // the request; without an image block the server never runs its
    // multimodal loader, so text-only requests pass through untouched.
    if (!hasImageContent(messages)) return undefined;
    const { messages: sanitized, count } = sanitizeMessages(messages);
    if (count === 0) return undefined;
    note("prompt", count);
    return { messages: sanitized };
  });
}
