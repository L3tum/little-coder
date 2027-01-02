import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  __setEvidenceDurableAdapter,
  getSessionStore,
  resetSessionStore,
  SNIPPET_CAP,
} from "../_shared/evidence-store.ts";
import type { MockPi } from "../_shared/test-mock.ts";

// ---------------------------------------------------------------------------
// Integration regression for the silent-feature-loss bug:
//
// Before the fix, evidence/index.ts kept its session store at MODULE scope
// and evidence-compact / browser-extract-retention imported it across the
// extension boundary. pi loads each extension through its own jiti
// instance (moduleCache: false → "ONE module instance per importing
// extension", see _shared/session-history.ts / _shared/subprocess.ts), so
// in production each consumer got its own private, always-empty copy: the
// post-compaction bridge never fired and pruned BrowserExtract
// placeholders never cited evidence IDs. vitest's single shared module
// graph made every old test green, hiding it.
//
// This test reproduces the PRODUCTION wiring in one process: each of the
// three extensions is loaded through its OWN fresh jiti instance with a
// mock ExtensionAPI (same harness shape as lsp/index.test.ts), all under
// one LITTLE_CODER_SESSION_ID. The evidence tool writes via instance 1;
// the compact and retention paths run through instances 2 and 3 and MUST
// see the entry.
// ---------------------------------------------------------------------------

const { createJiti } = await import("jiti");

/** Fresh jiti instance → fresh copy of the whole loaded extension graph. */
async function loadExtension<T = unknown>(relPath: string): Promise<T> {
  const jiti = createJiti(import.meta.url, { moduleCache: false });
  return (await jiti.import(relPath)) as T;
}

type LoadedExtension = {
  default: (pi: MockPi) => void;
};

function makePi() {
  const handlers: Record<string, Array<(...args: any[]) => any>> = {};
  const tools: Record<
    string,
    { execute: (id: string, args: any) => Promise<any> }
  > = {};
  const sent: Array<{ text: string; opts: unknown }> = [];
  const custom: Array<{ msg: any; opts: unknown }> = [];
  const notified: string[] = [];
  const pi = {
    on: (event: string, handler: (...args: any[]) => any) => {
      (handlers[event] ??= []).push(handler);
    },
    registerTool: (tool: {
      name: string;
      execute: (id: string, args: any) => Promise<any>;
    }) => {
      tools[tool.name] = tool;
    },
    registerMessageRenderer: (_type: string, _renderer: unknown) => {},
    sendUserMessage: async (text: string, opts: unknown) => {
      sent.push({ text, opts });
    },
    sendMessage: (msg: any, opts: unknown) => {
      custom.push({ msg, opts });
    },
    ui: { notify: (msg: string) => void notified.push(msg) },
  };
  // ExtensionAPI is structural here; the extensions only touch the bits above.
  return { pi: pi as any, handlers, tools, sent, custom, notified };
}

const URL = "https://en.wikipedia.org/wiki/Regression_Capital";
const SID = `lc-evidence-xloader-${process.pid}`;

describe("cross-extension evidence visibility under production (per-extension jiti) loading", () => {
  beforeEach(() => {
    process.env.LITTLE_CODER_SESSION_ID = SID;
    resetSessionStore(SID);
  });

  afterEach(() => {
    resetSessionStore(SID);
    resetSessionStore("other-session");
    __setEvidenceDurableAdapter(undefined);
    delete process.env.LITTLE_CODER_SESSION_ID;
    delete (globalThis as Record<string, unknown>)[
      "__littleCoderEvidenceStore"
    ];
    delete (globalThis as Record<string, unknown>)[
      "__littleCoderEvidenceBridgeState"
    ];
  });

  it("EvidenceAdd (instance 1) is seen by the compact bridge (instance 2) and the retention pruner (instance 3)", async () => {
    // --- instance 1: the evidence extension registers + executes its tools
    const evidencePi = makePi();
    const evidenceMod = await loadExtension<LoadedExtension>("./index.ts");
    evidenceMod.default(evidencePi.pi);
    for (const name of ["EvidenceAdd", "EvidenceGet", "EvidenceList"]) {
      expect(evidencePi.tools[name]).toBeDefined();
    }

    const longSnippet = "x".repeat(SNIPPET_CAP + 900);
    const addRes = await evidencePi.tools.EvidenceAdd.execute("t1", {
      source: URL,
      note: "founding year 1847",
      snippet: longSnippet,
    });
    expect(addRes.isError).toBeUndefined();
    const m = /^stored (e[0-9a-f]+): founding year 1847$/.exec(
      addRes.content[0].text,
    );
    expect(m).not.toBeNull();
    const evidenceId = m![1];

    // SNIPPET_CAP write-time truncation is unchanged: the stored snippet
    // is the first SNIPPET_CAP chars plus the marker suffix (original
    // EvidenceAdd behavior — 1069 chars for a cap of 1024).
    const stored = getSessionStore(SID); // vitest-side 4th module view
    expect(stored).toHaveLength(1);
    expect(
      stored[0].snippet.startsWith(longSnippet.slice(0, SNIPPET_CAP)),
    ).toBe(true);
    expect(stored[0].snippet).toContain(
      `\n[... snippet truncated, kept ${SNIPPET_CAP} chars ...]`,
    );
    // ...and the other tools read the same store.
    const getRes = await evidencePi.tools.EvidenceGet.execute("t2", {
      id: evidenceId,
    });
    expect(getRes.content[0].text).toContain("founding year 1847");
    const listRes = await evidencePi.tools.EvidenceList.execute("t3", {});
    expect(listRes.content[0].text).toContain(`${evidenceId}\t${URL}`);

    // --- instance 2: evidence-compact's session_compact path MUST see the entry
    const compactPi = makePi();
    const compactMod = await loadExtension<LoadedExtension>(
      "../evidence-compact/index.ts",
    );
    compactMod.default(compactPi.pi);
    expect(compactPi.handlers.session_compact).toHaveLength(1);
    await compactPi.handlers.session_compact[0](
      { reason: "threshold" },
      { ui: { notify: (msg: string) => void compactPi.notified.push(msg) } },
    );

    // The bridge crosses the loader boundary (it sees instance 1's entry) and
    // arrives as a nextTurn custom message, NOT a turn-triggering user
    // message — sendUserMessage always triggers a turn, which had the agent
    // answering its own notice.
    expect(compactPi.sent).toHaveLength(0);
    expect(compactPi.custom).toHaveLength(1);
    expect(compactPi.custom[0].msg.customType).toBe("evidence-bridge");
    expect(compactPi.custom[0].msg.content).toContain(
      "Nothing follows this line",
    );
    expect(compactPi.custom[0].msg.content).toContain(
      "1 evidence entry you saved earlier is kept out-of-band",
    );
    expect(compactPi.custom[0].msg.content).toContain("EvidenceList");
    expect(compactPi.custom[0].msg.content).toContain("EvidenceGet");
    expect(compactPi.custom[0].opts).toEqual({ deliverAs: "nextTurn" });
    expect(compactPi.notified.join("\n")).toContain(
      "1 evidence entry preserved",
    );

    // --- instance 2b: a SECOND, independently loaded copy of the same
    // extension (pi's duplicate-load / post-reload shape) must not announce
    // the identical set again. Only the globalThis bridge state can enforce
    // that across jiti instances.
    const compactPi2 = makePi();
    const compactMod2 = await loadExtension<LoadedExtension>(
      "../evidence-compact/index.ts",
    );
    compactMod2.default(compactPi2.pi);
    await compactPi2.handlers.session_compact[0](
      { reason: "threshold" },
      { ui: { notify: (msg: string) => void compactPi2.notified.push(msg) } },
    );
    expect(compactPi2.custom).toHaveLength(0);
    expect(compactPi2.notified.join("\n")).toContain("not repeated");
    // ...and a changed set is announced again, by whichever copy sees it.
    await evidencePi.tools.EvidenceAdd.execute("t4", {
      source: `${URL}#second`,
      note: "second entry",
      snippet: "y",
    });
    await compactPi2.handlers.session_compact[0](
      { reason: "manual" },
      { ui: { notify: (msg: string) => void compactPi2.notified.push(msg) } },
    );
    expect(compactPi2.custom).toHaveLength(1);
    expect(compactPi2.custom[0].msg.content).toContain("2 evidence entries");
    expect(compactPi2.custom[0].msg.content).toContain("Triggered by /compact");

    // --- instance 3: browser-extract-retention's context path MUST cite the entry
    const retentionPi = makePi();
    const retentionMod = await loadExtension<LoadedExtension>(
      "../browser-extract-retention/index.ts",
    );
    retentionMod.default(retentionPi.pi);
    expect(retentionPi.handlers.context).toHaveLength(1);

    // 3 extracts → the oldest is pruned; its URL matches the evidence source.
    const mkExtract = (i: number) => [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: `c${i}`,
            name: "BrowserExtract",
            arguments: { cursor: String(i * 2048) },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: `c${i}`,
        toolName: "BrowserExtract",
        content: [{ type: "text", text: `raw page chunk ${i} `.repeat(200) }],
        isError: false,
        timestamp: i,
      },
    ];
    const messages: any[] = [
      { role: "user", content: "when was it founded?" },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "nav",
            name: "BrowserNavigate",
            arguments: { url: URL },
          },
        ],
      },
      ...mkExtract(0),
      ...mkExtract(1),
      ...mkExtract(2),
    ];
    const ctxRes = await retentionPi.handlers.context[0]({ messages });
    expect(ctxRes).toBeDefined();
    const pruned: any = ctxRes.messages[3]; // oldest BrowserExtract result
    expect(pruned.toolName).toBe("BrowserExtract");
    const placeholder: string = pruned.content[0].text;
    expect(placeholder).toContain("pruned");
    expect(placeholder).toContain(`URL: ${URL}`);
    // The silent no-op before the fix: this line cited nothing.
    expect(placeholder).toContain(`${evidenceId} (founding year 1847)`);
    expect(placeholder).toContain("EvidenceGet <id> to recall any snippet");
  });

  it("a different session's evidence stays invisible (keying still enforced)", async () => {
    const compactPi = makePi();
    const compactMod = await loadExtension<LoadedExtension>(
      "../evidence-compact/index.ts",
    );
    compactMod.default(compactPi.pi);

    // Store the entry under a DIFFERENT session id, then compact as SID.
    resetSessionStore(SID);
    const { evidenceBucket } = await loadExtension<
      typeof import("../_shared/evidence-store.ts")
    >("../_shared/evidence-store.ts");
    evidenceBucket("other-session").push({
      id: "e99",
      source: URL,
      note: "belongs elsewhere",
      snippet: "s",
    });

    await compactPi.handlers.session_compact[0](
      {},
      { ui: { notify: () => {} } },
    );
    expect(compactPi.custom).toHaveLength(0); // no bridge: SID's store is empty
    evidenceBucket("other-session").splice(0);
  });
});
