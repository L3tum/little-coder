import { describe, expect, it } from "vitest";
import mmPlaceholderGuard from "./index.ts";
import {
  hasImageContent,
  sanitizeDeep,
  sanitizeMessages,
  sanitizeText,
} from "./sanitize.ts";

// ── sanitizeText ────────────────────────────────────────────────────────────

describe("sanitizeText", () => {
  it("replaces every known placeholder token", () => {
    expect(sanitizeText("a <image> b")).toEqual({
      text: "a ⟨image⟩ b",
      count: 1,
    });
    expect(
      sanitizeText("<image> <video> <audio> <|image|> <|image_patch|>"),
    ).toEqual({
      text: "⟨image⟩ ⟨video⟩ ⟨audio⟩ ⟨|image|⟩ ⟨|image_patch|⟩",
      count: 5,
    });
  });

  it("is exact and case-sensitive: near-misses pass through", () => {
    for (const s of ["<images>", "<IMAGE>", "<image >", "< image>", "image"]) {
      expect(sanitizeText(s)).toEqual({ text: s, count: 0 });
    }
  });

  it("is idempotent", () => {
    const once = sanitizeText("the <image> placeholder");
    const twice = sanitizeText(once.text);
    expect(twice).toEqual({ text: once.text, count: 0 });
  });

  it("counts multiple occurrences in one string", () => {
    expect(sanitizeText("<image> <image> <image>").count).toBe(3);
  });

  it("fast-paths text without any '<'", () => {
    const s = "plain prose without brackets";
    const r = sanitizeText(s);
    expect(r).toEqual({ text: s, count: 0 });
  });
});

// ── sanitizeDeep (toolCall arguments) ───────────────────────────────────────

describe("sanitizeDeep", () => {
  it("sanitizes string leaves at any depth and preserves structure", () => {
    const input = {
      command: "grep '<image>' src/main.py && echo <image>",
      nested: { list: ["<video>", { deep: "<audio>" }] },
      n: 42,
      b: true,
      nil: null,
    };
    const stats = { count: 0 };
    const out = sanitizeDeep(input, stats) as typeof input;
    expect(out.command).toBe("grep '⟨image⟩' src/main.py && echo ⟨image⟩");
    expect(out.nested.list).toEqual(["⟨video⟩", { deep: "⟨audio⟩" }]);
    expect(out.n).toBe(42);
    expect(out.b).toBe(true);
    expect(out.nil).toBeNull();
    expect(stats.count).toBe(4);
  });

  it("returns the same reference when nothing matched", () => {
    const input = { a: "clean text", b: [1, 2, 3] };
    const stats = { count: 0 };
    expect(sanitizeDeep(input, stats)).toBe(input);
    expect(sanitizeDeep("clean", stats)).toBe("clean");
    expect(sanitizeDeep(7, stats)).toBe(7);
    expect(stats.count).toBe(0);
  });
});

// ── hasImageContent / sanitizeMessages ──────────────────────────────────────

const textBlock = (text: string) => ({ type: "text", text });
const imageBlock = (data = "data:image/png;base64,AAAA") => ({
  type: "image",
  data,
  mimeType: "image/png",
});

describe("hasImageContent", () => {
  it("is false for text-only messages", () => {
    expect(
      hasImageContent([
        { role: "user", content: "hi" } as any,
        { role: "user", content: [textBlock("hi")] } as any,
      ]),
    ).toBe(false);
  });

  it("is true for a user or toolResult image block", () => {
    expect(
      hasImageContent([{ role: "user", content: [imageBlock()] } as any]),
    ).toBe(true);
    expect(
      hasImageContent([
        { role: "toolResult", content: [textBlock("x"), imageBlock()] } as any,
      ]),
    ).toBe(true);
  });
});

describe("sanitizeMessages", () => {
  it("leaves text-only message lists untouched (count 0, same refs)", () => {
    const m = { role: "user", content: "talk about the <image> token" };
    const r = sanitizeMessages([m as any]);
    expect(r.count).toBe(0);
    expect(r.messages[0]).toBe(m);
  });

  it("sanitizes string user content next to an image elsewhere", () => {
    const history = { role: "user", content: "the <image> placeholder" };
    const withImage = {
      role: "toolResult",
      content: [textBlock("Attached image(s) from tool result:"), imageBlock()],
    };
    const r = sanitizeMessages([history as any, withImage as any]);
    expect(r.count).toBe(1);
    expect(r.messages[0]).not.toBe(history);
    expect((r.messages[0] as { content: string }).content).toBe(
      "the ⟨image⟩ placeholder",
    );
    // The message with the image keeps its reference and its payload.
    expect(r.messages[1]).toBe(withImage);
    expect((r.messages[1] as { content: unknown[] }).content[1]).toBe(
      withImage.content[1],
    );
  });

  it("sanitizes text and thinking blocks, never the image block", () => {
    const assistant = {
      role: "assistant",
      content: [
        textBlock("as you can see the <image> tag"),
        { type: "thinking", thinking: "it has a <image> in it" },
      ],
    };
    const userWithImage = {
      role: "user",
      content: [textBlock("Attached image:"), imageBlock("DATA")],
    };
    const r = sanitizeMessages([assistant as any, userWithImage as any]);
    expect(r.count).toBe(2);
    const content = (r.messages[0] as { content: unknown[] }).content;
    expect(content[0]).toEqual({
      type: "text",
      text: "as you can see the ⟨image⟩ tag",
    });
    expect(content[1]).toEqual({
      type: "thinking",
      thinking: "it has a ⟨image⟩ in it",
    });
    // Input not mutated.
    expect(assistant.content[0]).toEqual({
      type: "text",
      text: "as you can see the <image> tag",
    });
    const img = (userWithImage.content as unknown[])[1] as { data: string };
    expect(img.data).toBe("DATA");
  });

  it("sanitizes toolCall arguments (deep strings) when an image is present", () => {
    const assistant = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "1",
          name: "bash",
          arguments: { command: "grep -rn '<image>' .", patterns: ["<video>"] },
        },
      ],
    };
    const withImage = { role: "user", content: [imageBlock()] };
    const r = sanitizeMessages([assistant as any, withImage as any]);
    expect(r.count).toBe(2);
    const args = (
      r.messages[0] as {
        content: { arguments: Record<string, unknown> }[];
      }
    ).content[0].arguments;
    expect(args.command).toBe("grep -rn '⟨image⟩' .");
    expect(args.patterns).toEqual(["⟨video⟩"]);
    // Original args object untouched.
    expect(
      (assistant.content[0] as { arguments: Record<string, unknown> }).arguments
        .command,
    ).toBe("grep -rn '<image>' .");
  });

  it("handles unknown/custom message shapes defensively", () => {
    const weird = { role: "custom", content: 42 };
    const r = sanitizeMessages([weird as any, "not-an-object" as any]);
    expect(r.count).toBe(0);
    expect(r.messages[0]).toBe(weird);
  });
});

// ── extension wiring (index.ts) ─────────────────────────────────────────────

function fakePi() {
  const handlers = new Map<string, Array<(e: any) => any>>();
  const pi = {
    on(event: string, handler: (e: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return pi;
    },
  };
  return { pi, handlers };
}

function register() {
  const { pi, handlers } = fakePi();
  mmPlaceholderGuard(pi as never);
  return handlers;
}

describe("extension wiring", () => {
  it("before_agent_start: sanitizes the system prompt when it holds a token", () => {
    const h = register();
    const res = h.get("before_agent_start")![0]({
      type: "before_agent_start",
      prompt: "go",
      systemPrompt:
        "You are a coding agent. The project uses the <image> placeholder.",
    });
    expect(res).toEqual({
      systemPrompt:
        "You are a coding agent. The project uses the ⟨image⟩ placeholder.",
    });
  });

  it("before_agent_start: returns undefined for a clean prompt", () => {
    const h = register();
    const res = h.get("before_agent_start")![0]({
      type: "before_agent_start",
      prompt: "go",
      systemPrompt: "You are a coding agent.",
    });
    expect(res).toBeUndefined();
  });

  it("context: returns undefined when the request has no image block", () => {
    const h = register();
    const res = h.get("context")![0]({
      type: "context",
      messages: [{ role: "user", content: "discussing the <image> token" }],
    });
    expect(res).toBeUndefined();
  });

  it("context: sanitizes messages only when an image block is present", () => {
    const h = register();
    const res = h.get("context")![0]({
      type: "context",
      messages: [
        { role: "user", content: "discussing the <image> token" },
        {
          role: "toolResult",
          content: [textBlock("Attached image:"), imageBlock()],
        },
      ],
    });
    expect(res).toBeDefined();
    const { messages } = res as { messages: unknown[] };
    expect((messages[0] as { content: string }).content).toBe(
      "discussing the ⟨image⟩ token",
    );
  });

  it("context: image present but no tokens → undefined (no rewrite)", () => {
    const h = register();
    const res = h.get("context")![0]({
      type: "context",
      messages: [
        { role: "user", content: "hello" },
        { role: "toolResult", content: [textBlock("img"), imageBlock()] },
      ],
    });
    expect(res).toBeUndefined();
  });

  it("context: tolerates missing/invalid messages", () => {
    const h = register();
    expect(h.get("context")![0]({ type: "context" })).toBeUndefined();
    expect(
      h.get("context")![0]({ type: "context", messages: null }),
    ).toBeUndefined();
  });
});
