import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { getToolPath } from "../_shared/get-tool-path.ts";

//
// plan-delete-guard — extends plannotator's planning-phase tool gate to the
// `delete` tool.
//
// Plannotator's planning phase restricts `write`/`edit` to markdown files
// inside the working directory, but the bundled `delete` tool (see
// session-delete) did not pass through that gate: a planning agent could
// still delete session-tracked files during planning. This extension gives
// `delete` the SAME treatment as `write`/`edit`:
//
//   - during plannotator's PLANNING phase, delete is allowed only when the
//     target passes plannotator's own `isPlanWritePathAllowed` (a markdown
//     file inside cwd — exactly the set of files a planning agent can have
//     created itself in this session);
//   - in every other phase (idle/executing), delete is untouched;
//   - the legacy prompt-only plan mode gates nothing machine-side — for
//     `delete` as for `write`/`edit` (the planning prompt carries that
//     mode's contract).
//
// Failure direction (fail-OPEN, deliberately): if the plannotator modules
// fail to load, plannotator is not active in this session, or the phase
// query times out, the guard blocks nothing — the planning phase is owned
// by plannotator, and the session-delete tracker (only files successfully
// written in THIS session are deletable) remains the file-safety backstop
// in every mode.
//
// The phase is queried via plannotator's official request protocol
// (`plannotator:request`, action `plan-mode`, mode `status` —
// side-effect-free by design; the same channel the mode-commands pipeline
// uses for enter/exit). The guard never mirrors phase state itself.

// 250 ms, not plannotator's own 5 s PLANNOTATOR_TIMEOUT_MS: the guard sits
// on the interactive tool-call hot path, where a hung/absent plannotator
// must not stall the model's turn — and failing open is safe because the
// session-delete tracker stays the backstop (during planning, the only
// deletable files are ones the planning agent wrote itself this session).
// Known cost: on pi standalone WITHOUT plannotator, every `delete` pays the
// full 250 ms (no listener answers the status query). In little-coder
// plannotator is always loaded (`littleCoder.packages`), so responses are
// immediate and the stall is theoretical there.
const STATUS_TIMEOUT_MS = 250;

type PlanWritePredicate = (path: string, cwd: string) => boolean;

// Module-level memoization (Performance F1): each dynamic import resolves
// exactly once per process — a repeated delete call must not re-pay
// node_modules resolution (measured ~0.7 ms per call) or re-run the ESM
// machinery. The CACHED PROMISE is stored, so a failed import fails
// identically on every later call — the same outcome the ESM loader itself
// would produce for the same specifier.
let requestChannelImport: Promise<string | undefined> | undefined;

function loadRequestChannel(): Promise<string | undefined> {
  requestChannelImport ??= (async () => {
    try {
      const mod = await import("@plannotator/pi-extension/plannotator-events");
      return typeof mod.PLANNOTATOR_REQUEST_CHANNEL === "string"
        ? mod.PLANNOTATOR_REQUEST_CHANNEL
        : undefined;
    } catch {
      // Defensive: plannotator is a declared dependency and these subpaths
      // ship with it — a load failure (corrupt install, package layout
      // change) degrades to "no planning gate", and the session-delete
      // tracker remains the backstop.
      return undefined;
    }
  })();
  return requestChannelImport;
}

let planWritePredicateImport:
  Promise<PlanWritePredicate | undefined> | undefined;

function loadPlanWritePredicate(): Promise<PlanWritePredicate | undefined> {
  planWritePredicateImport ??= (async () => {
    try {
      const mod = await import("@plannotator/pi-extension/tool-scope");
      return typeof mod.isPlanWritePathAllowed === "function"
        ? mod.isPlanWritePathAllowed
        : undefined;
    } catch {
      return undefined; // predicate unavailable → fail open (tracker is the backstop)
    }
  })();
  return planWritePredicateImport;
}

async function isPlannotatorPlanning(pi: ExtensionAPI): Promise<boolean> {
  const channel = await loadRequestChannel();
  if (!channel) return false; // plannotator events module unavailable

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (planning: boolean) => {
      if (settled) return;
      settled = true;
      resolve(planning);
    };
    // No listener (plannotator absent/inactive) or a slow host must not
    // stall the tool call: a bounded wait, then fail open.
    const timer = setTimeout(() => settle(false), STATUS_TIMEOUT_MS);
    try {
      pi.events.emit(channel, {
        requestId: randomUUID(),
        action: "plan-mode",
        payload: { mode: "status" },
        respond(resp: unknown) {
          clearTimeout(timer);
          // Defensive: treat any malformed payload as "not planning"
          // (fail open) — the tracker is the backstop.
          const r = resp as {
            status?: unknown;
            result?: { phase?: unknown };
          } | null;
          settle(r?.status === "handled" && r?.result?.phase === "planning");
        },
      });
    } catch {
      clearTimeout(timer);
      settle(false);
    }
  });
}

export default function planDeleteGuard(pi: ExtensionAPI) {
  pi.on(
    "tool_call",
    async (event, ctx): Promise<ToolCallEventResult | undefined> => {
      if (event.toolName !== "delete") return;

      // Same `path`/`file_path` alias convention as permission-gate's
      // delete case (shared helper — see _shared/get-tool-path.ts).
      const input = event.input as Record<string, unknown>;
      const rawPath = getToolPath(input);
      if (!rawPath) return; // session-delete's handler rejects pathless calls

      if (!(await isPlannotatorPlanning(pi))) return;

      const isPlanWritePathAllowed = await loadPlanWritePredicate();
      if (!isPlanWritePathAllowed) return;

      if (!isPlanWritePathAllowed(rawPath, ctx.cwd)) {
        return {
          block: true,
          reason: `During planning, deletes are limited to markdown files (.md, .mdx) inside the working directory — the same rule as write/edit. Blocked: ${rawPath}`,
        };
      }
      return undefined;
    },
  );
}
