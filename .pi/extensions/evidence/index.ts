import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  __setEvidenceDurableAdapter,
  appendEvidenceEntry,
  getEvidenceEntries,
  getEvidenceEntry,
  getSessionStore,
  releaseSessionStore,
  resetSessionStore,
  SNIPPET_CAP,
  type EvidenceDurableAdapter,
  type EvidenceEntry,
} from "../_shared/evidence-store.ts";

// Port of local/tools/evidence.py. Per-session in-memory store of evidence
// entries. GAIA requires cite-before-answer, and these entries survive
// compaction (Phase 10's evidence-compact extension preserves them).
//
// The store itself lives in _shared/evidence-store.ts (globalThis-backed,
// leaf module) — NOT in module scope here: pi's per-extension jiti loader
// gives every importing extension its own copy of module-scope state, so a
// module-level Map made evidence written here invisible to evidence-compact
// and browser-extract-retention in production (see the header comment of
// _shared/evidence-store.ts for the full bug-class history). Re-exported
// below for back-compat with existing callers/tests.

// Exported so tests and any external callers can reach in (back-compat
// public API: getSessionStore / resetSessionStore / EvidenceEntry).
export {
  getEvidenceEntries,
  getEvidenceEntry,
  getSessionStore,
  releaseSessionStore,
  resetSessionStore,
};
export type { EvidenceEntry };
export { SNIPPET_CAP };

const DURABLE_FILE_MAX_BYTES = 8 * 1024 * 1024;

function durableDirectory(): string {
  const override = process.env.LITTLE_CODER_EVIDENCE_DIR;
  if (override?.trim()) return override.trim();
  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  return join(agentDir, "evidence");
}

function durablePath(sessionId: string): string {
  const digest = createHash("sha256")
    .update(sessionId)
    .digest("hex")
    .slice(0, 16);
  const label = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return join(durableDirectory(), `${label || "session"}-${digest}.json`);
}

/** node:fs-backed durable overflow archive. Writes are atomic and best-effort;
 * the leaf keeps its bounded memory copy if the filesystem is unavailable. */
const filesystemDurableAdapter: EvidenceDurableAdapter = {
  load(sessionId) {
    const path = durablePath(sessionId);
    try {
      if (statSync(path).size > DURABLE_FILE_MAX_BYTES) return [];
      const parsed = JSON.parse(readFileSync(path, "utf8")) as
        { entries?: EvidenceEntry[] } | EvidenceEntry[];
      return Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
    } catch {
      return [];
    }
  },
  save(sessionId, entries) {
    const path = durablePath(sessionId);
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(durableDirectory(), { recursive: true, mode: 0o700 });
      let bounded = entries.slice();
      const serialize = () => JSON.stringify({ version: 1, entries: bounded });
      // JSON escaping can expand hostile strings. Drop oldest complete
      // entries until the actual durable payload fits its byte budget.
      while (
        bounded.length > 0 &&
        Buffer.byteLength(serialize(), "utf8") > DURABLE_FILE_MAX_BYTES
      ) {
        bounded = bounded.slice(1);
      }
      writeFileSync(temporary, serialize(), { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, path);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        /* best-effort cleanup */
      }
    }
  },
  clear(sessionId) {
    try {
      unlinkSync(durablePath(sessionId));
    } catch {
      /* already absent or read-only */
    }
  },
};

export default function (pi: ExtensionAPI) {
  __setEvidenceDurableAdapter(filesystemDurableAdapter);
  pi.on("session_shutdown", async () => {
    // Keep the durable archive; only release the recent in-memory window.
    releaseSessionStore();
  });

  pi.registerTool({
    name: "EvidenceAdd",
    label: "EvidenceAdd",
    description:
      "Save a short evidence snippet with its source and a one-line note. " +
      "Use for any fact you will cite in your final answer. Snippet is capped at 1KB.",
    parameters: Type.Object({
      source: Type.String({ description: "URL or identifier of origin" }),
      note: Type.String({ description: "One-line summary for later recall" }),
      snippet: Type.String({ description: "The exact citable span (<=1KB)" }),
    }),
    async execute(_id, { source, note, snippet }) {
      const src = (source ?? "").trim();
      const n = (note ?? "").trim();
      let sn = snippet ?? "";
      if (!src) {
        return {
          content: [
            {
              type: "text",
              text: "Error: source is required (URL or identifier)",
            },
          ],
          details: {},
          isError: true,
        };
      }
      if (!n) {
        return {
          content: [
            {
              type: "text",
              text: "Error: note is required (1-line summary of the snippet)",
            },
          ],
          details: {},
          isError: true,
        };
      }
      if (!sn) {
        return {
          content: [{ type: "text", text: "Error: snippet is required" }],
          details: {},
          isError: true,
        };
      }
      if (sn.length > SNIPPET_CAP) {
        sn =
          sn.slice(0, SNIPPET_CAP) +
          `\n[... snippet truncated, kept ${SNIPPET_CAP} chars ...]`;
      }
      const id = "e" + randomBytes(3).toString("hex");
      const stored = appendEvidenceEntry({
        id,
        source: src,
        note: n,
        snippet: sn,
      });
      return {
        content: [{ type: "text", text: `stored ${id}: ${stored.note}` }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "EvidenceGet",
    label: "EvidenceGet",
    description: "Retrieve a previously-saved evidence entry by its id.",
    parameters: Type.Object({
      id: Type.String({ description: "Evidence id from EvidenceAdd/List" }),
    }),
    async execute(_id, { id }) {
      const eid = (id ?? "").trim();
      if (!eid) {
        return {
          content: [{ type: "text", text: "Error: id is required" }],
          details: {},
          isError: true,
        };
      }
      const e = getEvidenceEntry(eid);
      if (!e) {
        return {
          content: [
            { type: "text", text: `Error: evidence id '${eid}' not found` },
          ],
          details: {},
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `[${e.id}] source: ${e.source}\nnote: ${e.note}\nsnippet:\n${e.snippet}`,
          },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "EvidenceList",
    label: "EvidenceList",
    description:
      "List all evidence entries in this session: id, source, one-line note.",
    parameters: Type.Object({}),
    async execute() {
      const b = getEvidenceEntries();
      if (b.length === 0) {
        return {
          content: [{ type: "text", text: "(no evidence stored yet)" }],
          details: {},
        };
      }
      const lines = b.map((e) => `${e.id}\t${e.source}\t${e.note}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {},
      };
    },
  });
}
