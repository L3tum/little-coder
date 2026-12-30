/**
 * Ralph loop — run state machine.
 *
 * Two shapes, one verdict pipeline:
 *  - IN-SESSION (default): each round is one agent turn in the main session.
 *    The model does the work and calls the ralphRoundDone tool (terminal
 *    result); the harness judges and queues exactly one follow-up (next
 *    round / success report / stop wrap-up). The model's self-loop is
 *    driven by the queued messages, not by extension code.
 *  - FRESH (--fresh): the harness itself loops. Each round spawns an
 *    isolated RESEARCH/EXECUTION child (spawn mode, parentDepth 0, the
 *    shared depth config), parses the RALPH_ROUND_REPORT trailer, and
 *    judges. The main agent stays idle.
 *
 * Verdict (the single source of "did this round pass?"), in priority order:
 *  1. verify command present → pi.exec gate: non-zero exit fails the round
 *     (no judge); zero exit passes when there is no target.
 *  2. target present (with or without verify) → the read-only
 *     RALPH-EVALUATOR subagent returns strict JSON {"verdict":...};
 *     anything unparseable or not exactly "pass" is fail.
 *  3. neither → the evaluator judges "work complete".
 *
 * Judge/summarizer INFRA failures (spawn throw, error exit, empty output,
 * malformed JSON) count as FAIL plus one strike; 3 consecutive strikes
 * terminal-stop the run with a loud warning. A clean verdict resets strikes.
 *
 * Error turns (in-session mode): the turn_end cascade — consecutive LLM
 * error turns steer a nudge (budget 5), the 6th or the 10th total stops the
 * run; token-limit errors are skipped (token-limit-guard owns them); clean
 * stops and session_compact reset the consecutive counter. In --fresh mode
 * a failed worker spawn is an error turn of the same round (no round
 * increment), reset by the next clean spawn.
 *
 * Persistence: the SAME ledger the pipelines use (pipeline:run-state custom
 * entries + the state.json marker via writeRunState), so the delegation-log
 * extension's interrupted-run notice covers ralph runs unmodified (a
 * mid-run crash shows "interrupted after phase round-N"). The progress file
 * (mode 0600, harness-appends only) is the rolling memory threaded as an
 * 8 KB tail into every task.
 *
 * Spawn budget: 10 minutes per evaluator/summarizer spawn, 30 minutes per
 * --fresh worker spawn (env-overridable, see below).
 */

import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  CUSTOM_TYPE_RUN_STATE,
  makeRunId,
  safeFilePart,
  sessionDelegationDir,
  writeRunState,
  type RunState,
} from "../_shared/delegation-log.js";
import { harnessIntervention } from "../_shared/intervention.js";
import {
  applySubagentOverrides,
  builtInLittleCoderAgents,
  makeFailureResult,
  resolveDelegationDepthConfig,
  runAgent,
  toPhaseOutcome,
  type AgentConfig,
  type SingleResult,
} from "../_shared/delegation/api.js";
import { isTokenLimitError } from "../_shared/token-limit-error.ts";
import {
  createFenceNonce,
  errorNudgeMessage,
  evaluatorTask,
  extractRoundReport,
  freshWorkerTask,
  nextRoundMessage,
  roundResultText,
  successNoReportMessage,
  successReportMessage,
  startContractMessage,
  summarizerTask,
  tailText,
  wrapUpMessage,
  type RalphCommand,
} from "./contracts.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Consecutive LLM error turns before the harness stops the run. */
export const RALPH_ERROR_CASCADE_LIMIT = 5;
/** Total error-turn nudges before the harness stops the run (any mix). */
export const RALPH_MAX_TOTAL_ERROR_NUDGES = 10;
/** Consecutive evaluator infra failures (strikes) before terminal stop. */
export const RALPH_MAX_JUDGE_STRIKES = 3;
/**
 * Omitted --max-rounds means no round cap. Keep the old export as an
 * undefined-valued compatibility seam for callers that imported it; the
 * optional maxRounds representation avoids Infinity leaking into messages
 * and persisted data.
 */
export const RALPH_DEFAULT_MAX_ROUNDS: number | undefined = undefined;
export const RALPH_MAX_ROUNDS_CAP = 50;
/** Per-spawn watchdog: evaluator / summarizer. */
export const RALPH_SPAWN_TIMEOUT_MS = 10 * 60_000;
/** Per-spawn watchdog: --fresh worker. */
export const RALPH_ROUND_SPAWN_TIMEOUT_MS = 30 * 60_000;
/** Verify command budget. */
export const RALPH_VERIFY_TIMEOUT_MS = 120_000;
/** Progress-tail length threaded into tasks / results. */
export const RALPH_PROGRESS_TAIL_CHARS = 8000;

export function ralphSpawnTimeoutMs(): number {
  return readTimeoutEnv(
    "LITTLE_CODER_RALPH_SPAWN_TIMEOUT_MS",
    RALPH_SPAWN_TIMEOUT_MS,
  );
}
export function ralphRoundSpawnTimeoutMs(): number {
  return readTimeoutEnv(
    "LITTLE_CODER_RALPH_ROUND_SPAWN_TIMEOUT_MS",
    RALPH_ROUND_SPAWN_TIMEOUT_MS,
  );
}

function readTimeoutEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[pi-ralph-loop] Ignoring invalid ${name}="${raw}". Expected a positive integer (milliseconds).`,
    );
    return fallback;
  }
  return Math.floor(parsed);
}

// ---------------------------------------------------------------------------
// Run record + module state
// ---------------------------------------------------------------------------

export type RalphVerdict =
  | { kind: "pass"; reason: string; evidence: string; via: "verify" | "judge" }
  | { kind: "fail"; reason: string; evidence?: string; via: "verify" | "judge" }
  | { kind: "strike"; reason: string };

export interface RalphRun {
  runId: string;
  command: RalphCommand;
  /** Full original command argument (persisted as commandArgs). */
  question: string;
  /** Optional round cap; undefined means continue until another stop path. */
  maxRounds?: number;
  /** Per-run model for every Ralph child (overrides subagent settings). */
  model?: string;
  /** Evaluator-only model override (wins over model and settings). */
  evaluatorModel?: string;
  /**
   * IN-MEMORY ONLY — never persisted to the ledger or state.json (see the
   * provenance invariant on runVerify): a persisted shell command is the
   * exact hole this design refuses.
   */
  verifyCmd?: string;
  target?: string;
  /** --fresh mode: the harness loops, the main agent stays idle. */
  fresh: boolean;
  /** 1-based current round. */
  round: number;
  /** Consecutive LLM error turns (in-session) / failed worker spawns (fresh). */
  errorCascade: number;
  /** Total error-turn nudges for the whole run. */
  totalErrorNudges: number;
  /** Consecutive evaluator infra failures (a clean verdict resets). */
  judgeStrikes: number;
  /** Session sidecar dir (undefined for in-memory sessions → /tmp). */
  dir?: string;
  /** Durable rolling memory (harness-appends only). */
  progressPath: string;
  /** Per-run untrusted-fence nonce (shared by all of the run's fences). */
  nonce: string;
  startedAt: string;
  /** Aborted by /ralph-stop (also kills an in-flight fresh-mode child). */
  controller: AbortController;
  /** Set by /ralph-stop so the fresh loop exits at its next checkpoint. */
  stopRequested: boolean;
  /** Last verify output (kept for the summarizer on pass). */
  lastVerifyOutput?: string;
  /** Human label for the ledger / session name (preview, not the full arg). */
  label: string;
  /** Module-state key (session id or "in-memory"). */
  sessionKey: string;
}

const activeRuns = new Map<string, RalphRun>();
/**
 * Monotonic per-process sequence for activeRuns keys. The session key alone
 * is NOT unique by construction: in-memory sessions all resolve to
 * "in-memory", so two such sessions in one process would collide on the
 * same key — the second start would clobber the first run's entry, and the
 * first run's later detach would then evict the SECOND run (making it
 * un-stoppable via /ralph-stop). The sequence makes every key unique by
 * construction; lookups match on the run's sessionKey instead.
 */
let activeRunSeq = 0;

/** Collision-proof activeRuns key: session key + unique sequence. */
function activeRunKey(sessionKey: string): string {
  activeRunSeq += 1;
  return `${sessionKey}#${activeRunSeq}`;
}

/** Session key for module state (header id, or a stable in-memory key). */
export function ralphSessionKey(
  sessionManager?: { getHeader?: () => unknown } | null,
): string {
  const header = sessionManager?.getHeader?.();
  const id =
    header && typeof header === "object"
      ? (header as { id?: unknown }).id
      : undefined;
  return typeof id === "string" && id ? id : "in-memory";
}

export function getActiveRalphRun(
  sessionManager?: { getHeader?: () => unknown } | null,
): RalphRun | undefined {
  const key = ralphSessionKey(sessionManager);
  // Newest-first: when (pathologically) several runs share a session key,
  // the last started one wins — the same winner the old single-key Map
  // returned after its overwrite. The map is tiny (one entry per active
  // run), so a scan is the price of a collision-proof key.
  for (const run of [...activeRuns.values()].reverse()) {
    if (run.sessionKey === key) return run;
  }
  return undefined;
}

/** Test helper: drop module state between runs. */
export function resetRalphState(): void {
  for (const run of activeRuns.values()) run.controller.abort();
  activeRuns.clear();
}

// ---------------------------------------------------------------------------
// Progress file (durable rolling memory, mode 0600, harness-appends only)
// ---------------------------------------------------------------------------

function progressPathFor(
  dir: string | undefined,
  runId: string,
  sessionKey: string,
): string {
  if (dir) return join(dir, `ralph-${runId}.md`);
  // In-memory sessions have no sidecar dir: a private per-session dir under
  // the OS temp dir (never the workspace).
  const base = join(
    tmpdir(),
    "little-coder-ralph",
    safeFilePart(sessionKey) || "in-memory",
  );
  return join(base, `ralph-${runId}.md`);
}

function ensureProgressFile(run: RalphRun): void {
  try {
    statSync(run.progressPath);
    return; // already exists — do not read the whole progress file here
  } catch {
    /* create it below */
  }
  try {
    mkdirSync(dirname(run.progressPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      run.progressPath,
      [
        `# Ralph progress — /${run.command} (${run.runId})`,
        `Request: ${run.question}`,
        `Started: ${run.startedAt}`,
        `Verify: ${run.verifyCmd ?? "(none)"}`,
        `Target: ${run.target ?? "(round completion judged by the evaluator)"}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
  } catch {
    /* best-effort: a read-only dir must not break the loop */
  }
}

/** Append one section (the harness is the ONLY writer; mode 0600). */
export function appendProgress(run: RalphRun, section: string): void {
  try {
    mkdirSync(dirname(run.progressPath), { recursive: true, mode: 0o700 });
    appendFileSync(run.progressPath, `\n${section}\n`, { mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

export interface BoundedTailRead {
  text: string;
  /** Bytes before the returned suffix; used to keep the truncation notice. */
  omittedBytes: number;
}

/**
 * Read only a bounded suffix of a file. Four bytes per requested UTF-16 code
 * unit are enough to cover UTF-8, and one extra preceding byte lets us discard
 * a partial leading code point without ever allocating the whole file.
 */
export function readBoundedTailSync(
  filePath: string,
  maxBytes: number,
): BoundedTailRead {
  const byteCap = Number.isFinite(maxBytes)
    ? Math.max(0, Math.floor(maxBytes))
    : 0;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (byteCap === 0) return { text: "", omittedBytes: size };
    const length = Math.min(size, byteCap + 1);
    const start = Math.max(0, size - length);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count === 0) break;
      read += count;
    }

    let offset = 0;
    // If the preceding byte is a UTF-8 continuation byte, the suffix began in
    // the middle of a code point. Skip continuation bytes until the next lead.
    if (start > 0 && read > 0 && (buffer[0]! & 0xc0) === 0x80) {
      while (offset < read && (buffer[offset]! & 0xc0) === 0x80) offset++;
    }
    return {
      text: buffer.subarray(offset, read).toString("utf8"),
      omittedBytes: start + offset,
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The last RALPH_PROGRESS_TAIL_CHARS of the progress file. */
export function progressTail(run: RalphRun): string {
  try {
    // Four bytes per character plus one for the UTF-8 boundary byte. The cap
    // is independent of progress-file size, so large rolling logs stay cheap.
    const tail = readBoundedTailSync(
      run.progressPath,
      RALPH_PROGRESS_TAIL_CHARS * 4 + 1,
    );
    return tailText(
      tail.text,
      RALPH_PROGRESS_TAIL_CHARS,
      tail.omittedBytes,
      tail.omittedBytes > 0 ? "bytes" : "chars",
    );
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Ledger (pipeline:run-state custom entries + state.json marker)
// ---------------------------------------------------------------------------

function appendLedgerEntry(
  pi: ExtensionAPI,
  run: RalphRun,
  phase: string,
  status: "running" | "ok" | "failed",
  extra?: { error?: string; finishedAt?: string },
): void {
  const updatedAt = new Date().toISOString();
  try {
    pi.appendEntry(CUSTOM_TYPE_RUN_STATE, {
      runId: run.runId,
      command: run.command,
      phase,
      status,
      cwd: process.cwd(),
      startedAt: run.startedAt,
      updatedAt,
      specPath: run.progressPath,
      label: run.label,
      commandArgs: run.question,
      ...(extra?.error ? { error: extra.error } : {}),
      ...(extra?.finishedAt ? { finishedAt: extra.finishedAt } : {}),
    });
  } catch {
    /* the ledger is a sidecar; a write failure must not kill the loop */
  }
  writeRunState(run.dir, run.runId, {
    runId: run.runId,
    command: run.command,
    prompt: run.label,
    cwd: process.cwd(),
    status,
    startedAt: run.startedAt,
    updatedAt,
    phase,
    error: extra?.error,
    finishedAt: extra?.finishedAt,
    specPath: run.progressPath,
    commandArgs: run.question,
  } satisfies RunState);
}

/**
 * Record a round's START (the crash signature the interruption notice
 * reports: a start + round-N without an end is "interrupted after phase
 * round-N"). Round 1 begins with the start entry itself, so only N ≥ 2
 * gets its own entry.
 */
function recordRoundStart(pi: ExtensionAPI, run: RalphRun): void {
  if (run.round < 2) return;
  appendLedgerEntry(pi, run, `round-${run.round}`, "running");
}

function endRunLedger(
  pi: ExtensionAPI,
  run: RalphRun,
  status: "ok" | "failed",
  error?: string,
): void {
  const finishedAt = new Date().toISOString();
  appendLedgerEntry(pi, run, "end", status, { error, finishedAt });
}

// ---------------------------------------------------------------------------
// Child spawning (the fixed spawn contract, shared by judge/summarizer/worker)
// ---------------------------------------------------------------------------

function findAgent(name: string): AgentConfig | undefined {
  const agent = builtInLittleCoderAgents().find((a) => a.name === name);
  if (!agent) return undefined;
  // Ralph spawns children directly through runAgent, bypassing the
  // subagent tool's normal catalog preparation. Apply the same live
  // /subagent-model and /subagent-model-all overrides here so the evaluator
  // (and workers/summarizer) never silently inherit a broken parent model.
  return applySubagentOverrides([agent])[0];
}

/**
 * Spawn one child with the fixed ralph contract: isolated spawn, the SHARED
 * depth config (same source the subagent tool and pipelines use — never a
 * hardcoded ceiling), a per-kind watchdog chained to the run's abort
 * controller. Returns a PhaseOutcome; a spawn THROW becomes a failure
 * result (makeFailureResult) so the caller sees one shape.
 */
export async function spawnRalphAgent(
  run: RalphRun,
  pi: ExtensionAPI,
  agentName: string,
  task: string,
  timeoutMs: number,
): Promise<{
  outcome: ReturnType<typeof toPhaseOutcome>;
  result: SingleResult;
}> {
  const baseAgent = findAgent(agentName);
  const agent = baseAgent
    ? {
        ...baseAgent,
        ...(run.model ? { model: run.model } : {}),
        ...(agentName === "RALPH-EVALUATOR" && run.evaluatorModel
          ? { model: run.evaluatorModel }
          : {}),
      }
    : undefined;
  const depth = resolveDelegationDepthConfig(pi);
  if (!agent) {
    return {
      outcome: toPhaseOutcome(
        makeFailureResult(
          agentName,
          "user",
          task,
          `built-in agent ${agentName} not found`,
        ),
      ),
      result: makeFailureResult(
        agentName,
        "user",
        task,
        `built-in agent ${agentName} not found`,
      ),
    };
  }
  const child = new AbortController();
  const onRunAbort = () => child.abort(run.controller.signal.reason);
  if (run.controller.signal.aborted) {
    child.abort(run.controller.signal.reason);
  } else {
    run.controller.signal.addEventListener("abort", onRunAbort, { once: true });
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    timeout = setTimeout(
      () =>
        child.abort(
          new Error(
            `${agentName} exceeded the ${timeoutMs} ms ralph spawn budget`,
          ),
        ),
      timeoutMs,
    );
    timeout.unref?.();
  }
  let result: SingleResult;
  try {
    result = await runAgent({
      cwd: process.cwd(),
      agents: [agent],
      agentName: agent.name,
      task,
      delegationMode: "spawn",
      parentDepth: depth.currentDepth,
      parentAgentStack: depth.ancestorAgentStack,
      maxDepth: depth.maxDepth,
      preventCycles: depth.preventCycles,
      signal: child.signal,
      makeDetails: (results) => ({
        mode: "single",
        delegationMode: "spawn",
        projectAgentsDir: null,
        results,
      }),
    });
  } catch (err) {
    result = makeFailureResult(
      agent.name,
      agent.source,
      task,
      err instanceof Error ? err.message : String(err),
      agent.model,
    );
  } finally {
    if (timeout) clearTimeout(timeout);
    run.controller.signal.removeEventListener("abort", onRunAbort);
  }
  return { outcome: toPhaseOutcome(result), result };
}

// ---------------------------------------------------------------------------
// The verify gate
// ---------------------------------------------------------------------------

/**
 * Run the verify command via pi.exec (the host's own shell helper). Returns
 * { ok, outputTail } — output is the combined stdout+stderr tail (8 KB).
 *
 * PROVENANCE INVARIANT (Security LOW-2 audit; regression-pinned in
 * provenance.test.ts): `run.verifyCmd` is ONLY ever the string the USER
 * typed into this process's slash command (`--verify CMD`, parseRalphArgs)
 * and held in the in-memory run. It is deliberately ABSENT from every
 * persisted artifact — the ledger entries (appendLedgerEntry) and the
 * sidecar state.json (writeRunState) — because those are files other
 * local processes can write, and this function is the one place a stored
 * string would come back as code. A reload path that reads a record must
 * never gain the ability to shell out: getActiveRalphRun keys off
 * in-memory runs only, and the progress file (which PRINTS the command in
 * its header, display-only) is never parsed for execution. Accepted
 * residual: anyone who can type this slash command (or drive the web UI
 * with the password) already has full shell as the harness user — the
 * invariant guards the WEAKER channels (planted sidecar/ledger files),
 * not the operator's own keyboard.
 */
export async function runVerify(
  run: RalphRun,
  pi: ExtensionAPI,
): Promise<{ ok: boolean; output: string }> {
  const shell = getShellConfig().shell;
  try {
    const res = await pi.exec(shell, ["-c", run.verifyCmd!], {
      timeout: RALPH_VERIFY_TIMEOUT_MS,
      cwd: process.cwd(),
      signal: run.controller.signal,
    });
    const output = tailText(
      `${res.stdout}\n${res.stderr}`,
      RALPH_PROGRESS_TAIL_CHARS,
    );
    return { ok: res.code === 0, output };
  } catch (err) {
    // pi.exec rejecting (spawn failure / host error) is a non-zero gate.
    return {
      ok: false,
      output: tailText(
        `verify command failed to execute: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
}

// ---------------------------------------------------------------------------
// The verdict pipeline (single source of "did this round pass?")
// ---------------------------------------------------------------------------

/**
 * Judge one round. Priority: verify gate → (verify-only passes on exit 0;
 * verify+target goes to the evaluator for target confirmation) → evaluator.
 * Evaluator infra failures return a STRIKE (caller: count, 3 consecutive
 * terminal-stop). A clean verdict (pass or judge-fail) resets strikes.
 */
export async function judgeRound(
  run: RalphRun,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  roundReport: string,
): Promise<RalphVerdict> {
  if (run.verifyCmd) {
    const gate = await runVerify(run, pi);
    run.lastVerifyOutput = gate.output;
    if (!gate.ok) {
      run.judgeStrikes = 0;
      return {
        kind: "fail",
        via: "verify",
        reason: `verify command exited non-zero (or failed to run)`,
        evidence: gate.output,
      };
    }
    if (!run.target) {
      run.judgeStrikes = 0;
      return {
        kind: "pass",
        via: "verify",
        reason: `verify command \`${run.verifyCmd}\` exited 0`,
        evidence: gate.output,
      };
    }
    // verify passed + target given: the evaluator confirms the target.
    return runEvaluator(run, pi, ctx, roundReport, gate.output);
  }
  return runEvaluator(run, pi, ctx, roundReport, undefined);
}

export function parseEvaluatorJson(
  text: string,
): { verdict: string; reason: string; evidence: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.verdict !== "string" || typeof obj.reason !== "string") {
      return undefined;
    }
    return {
      verdict: obj.verdict,
      reason: obj.reason,
      evidence: typeof obj.evidence === "string" ? obj.evidence : "",
    };
  } catch {
    return undefined;
  }
}

async function runEvaluator(
  run: RalphRun,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  roundReport: string,
  verifyOutput: string | undefined,
): Promise<RalphVerdict> {
  const { outcome } = await spawnRalphAgent(
    run,
    pi,
    "RALPH-EVALUATOR",
    evaluatorTask({
      nonce: run.nonce,
      command: run.command,
      question: run.question,
      target: run.target,
      verifyOutput,
      verifyLabel: run.verifyCmd,
      roundReport,
    }),
    ralphSpawnTimeoutMs(),
  );
  if (!outcome.ok) {
    const infra = outcome.error ?? "evaluator produced no output";
    run.judgeStrikes += 1;
    ctx.ui?.notify?.(
      `ralph-loop: evaluator infra failure (${infra}) — strike ${run.judgeStrikes} of ${RALPH_MAX_JUDGE_STRIKES}`,
      "warning",
    );
    return { kind: "strike", reason: `evaluator infra failure: ${infra}` };
  }
  const parsed = parseEvaluatorJson(outcome.text);
  if (!parsed) {
    // Malformed JSON: the judge spoke but not the contract language.
    run.judgeStrikes += 1;
    ctx.ui?.notify?.(
      `ralph-loop: evaluator returned malformed JSON — strike ${run.judgeStrikes} of ${RALPH_MAX_JUDGE_STRIKES}`,
      "warning",
    );
    return {
      kind: "strike",
      reason: "evaluator returned malformed JSON",
    };
  }
  run.judgeStrikes = 0;
  if (parsed.verdict === "pass") {
    return {
      kind: "pass",
      via: "judge",
      reason: parsed.reason,
      evidence: parsed.evidence,
    };
  }
  return {
    kind: "fail",
    via: "judge",
    reason: parsed.reason,
    evidence: parsed.evidence,
  };
}

// ---------------------------------------------------------------------------
// The summarizer (report on pass)
// ---------------------------------------------------------------------------

async function spawnSummarizer(
  run: RalphRun,
  pi: ExtensionAPI,
): Promise<string | undefined> {
  const { outcome } = await spawnRalphAgent(
    run,
    pi,
    "RALPH-SUMMARIZER",
    summarizerTask({
      nonce: run.nonce,
      command: run.command,
      question: run.question,
      round: run.round,
      maxRounds: run.maxRounds,
      progressTail: progressTail(run),
      verifyOutput: run.lastVerifyOutput,
      verifyLabel: run.verifyCmd,
    }),
    ralphSpawnTimeoutMs(),
  );
  return outcome.ok ? outcome.text : undefined;
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

export interface RalphStartOptions {
  /** Undefined (or Infinity for defensive callers) means no round cap. */
  maxRounds?: number;
  model?: string;
  evaluatorModel?: string;
  verify?: string;
  target?: string;
  fresh: boolean;
}

export function clampMaxRounds(
  raw: number | undefined,
  ctx?: ExtensionContext,
): number | undefined {
  // No flag is the normal Ralph loop: keep going until the target or another
  // terminal safeguard fires. Infinity is accepted defensively for callers
  // that used an unbounded numeric sentinel before this representation.
  if (raw === undefined || raw === Number.POSITIVE_INFINITY) {
    return RALPH_DEFAULT_MAX_ROUNDS;
  }
  let n = Math.floor(raw);
  if (!Number.isFinite(n) || n < 1) n = 1;
  if (n > RALPH_MAX_ROUNDS_CAP) {
    ctx?.ui?.notify?.(
      `ralph-loop: --max-rounds ${n} exceeds the cap; using ${RALPH_MAX_ROUNDS_CAP}.`,
      "warning",
    );
    n = RALPH_MAX_ROUNDS_CAP;
  }
  return n;
}

export function makeRalphLabel(
  command: RalphCommand,
  question: string,
): string {
  const preview = question.replace(/\s+/g, " ").trim().slice(0, 48);
  return `${command}: ${preview}`;
}

/**
 * Create the run record + persist its start (ledger entry, state.json
 * marker, progress-file header, footer status). The caller sends the start
 * contract message (in-session) or starts the fresh loop.
 */
export function startRalphRun(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  command: RalphCommand,
  question: string,
  opts: RalphStartOptions,
): RalphRun {
  const sessionKey = ralphSessionKey(ctx.sessionManager);
  const dir = sessionDelegationDir(ctx.sessionManager);
  const run: RalphRun = {
    runId: makeRunId(),
    command,
    question,
    maxRounds: clampMaxRounds(opts.maxRounds, ctx),
    model: opts.model,
    evaluatorModel: opts.evaluatorModel,
    verifyCmd: opts.verify,
    target: opts.target,
    fresh: opts.fresh,
    round: 1,
    errorCascade: 0,
    totalErrorNudges: 0,
    judgeStrikes: 0,
    dir,
    progressPath: "",
    nonce: createFenceNonce(),
    startedAt: new Date().toISOString(),
    controller: new AbortController(),
    stopRequested: false,
    label: makeRalphLabel(command, question),
    sessionKey,
  };
  run.progressPath = progressPathFor(dir, run.runId, sessionKey);
  ensureProgressFile(run);
  appendLedgerEntry(pi, run, "start", "running");
  activeRuns.set(activeRunKey(sessionKey), run);
  setRalphStatus(ctx, run);
  return run;
}

export function setRalphStatus(ctx: ExtensionContext, run: RalphRun): void {
  const mode = run.fresh ? "fresh" : "in-session";
  const round =
    run.maxRounds === undefined
      ? `round ${run.round} (unlimited)`
      : `round ${run.round}/${run.maxRounds}`;
  ctx.ui?.setStatus?.("ralph", `${run.command} ${round} [${mode}]`);
}

export function clearRalphStatus(ctx: ExtensionContext): void {
  ctx.ui?.setStatus?.("ralph", undefined);
}

function detachRun(run: RalphRun): void {
  // Identity-based removal: the map key is a collision-proof sequence key
  // (see activeRunKey), so detach by the run object, not the session key —
  // a shared session key must never evict a DIFFERENT run's entry.
  for (const [key, r] of activeRuns) {
    if (r === run) {
      activeRuns.delete(key);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Verdict application — the round-done core (in-session tool + fresh loop)
// ---------------------------------------------------------------------------

export interface RoundOutcome {
  verdict: RalphVerdict;
  /** The round the verdict was judged for (before any advance). */
  judgedRound: number;
  /** true → the run is over (ok or failed). */
  terminal: boolean;
  terminalStatus?: "ok" | "failed";
  /** Human-readable terminal reason (notifications / ledger error field). */
  terminalReason?: string;
  /** The follow-up to queue (next round / success report / stop wrap-up). */
  followUp?: string;
}

/**
 * Apply a verdict to the run: progress section, strikes, the next-round
 * ledger entry (when the loop continues — the single round-advance point,
 * so both modes record round-N exactly once), the terminal decision, and
 * the follow-up to queue. Does NOT send the follow-up or write the
 * terminal ledger entry — the caller does, with its own ctx.
 */
export function applyVerdict(
  run: RalphRun,
  pi: ExtensionAPI,
  verdict: RalphVerdict,
): RoundOutcome {
  const judgedRound = run.round;
  // Strikes terminal-stop BEFORE anything else (the progress section still
  // records the round for the audit trail).
  const strikesTerminal =
    verdict.kind === "strike" && run.judgeStrikes >= RALPH_MAX_JUDGE_STRIKES;
  const section =
    verdict.kind === "pass"
      ? `## Round ${judgedRound} — PASS (${verdict.via})\n${verdict.reason}\n${verdict.evidence}`
      : verdict.kind === "strike"
        ? `## Round ${judgedRound} — INCONCLUSIVE (strike ${run.judgeStrikes}/${RALPH_MAX_JUDGE_STRIKES})\n${verdict.reason}`
        : `## Round ${judgedRound} — FAIL (${verdict.via})\n${verdict.reason}${
            verdict.evidence ? `\n${verdict.evidence}` : ""
          }`;
  appendProgress(run, section);
  if (strikesTerminal) {
    const reason = `the evaluator failed ${RALPH_MAX_JUDGE_STRIKES} times in a row (infra) — the run cannot be judged`;
    return {
      verdict,
      judgedRound,
      terminal: true,
      terminalStatus: "failed",
      terminalReason: reason,
      followUp: wrapUpMessage(reason, judgedRound, run.maxRounds, run.command),
    };
  }
  if (verdict.kind === "pass") {
    return {
      verdict,
      judgedRound,
      terminal: true,
      terminalStatus: "ok",
      terminalReason: `target met (round ${judgedRound}, ${verdict.via})`,
    };
  }
  if (run.maxRounds !== undefined && judgedRound >= run.maxRounds) {
    const reason = `max rounds (${run.maxRounds}) reached`;
    return {
      verdict,
      judgedRound,
      terminal: true,
      terminalStatus: "failed",
      terminalReason: reason,
      followUp: wrapUpMessage(reason, judgedRound, run.maxRounds, run.command),
    };
  }
  // Fail (or a non-terminal strike): the next round starts.
  run.round += 1;
  recordRoundStart(pi, run);
  return {
    verdict,
    judgedRound,
    terminal: false,
    followUp: nextRoundMessage(run.round, run.maxRounds),
  };
}

// ---------------------------------------------------------------------------
// In-session: ralphRoundDone handling (the terminal tool result)
// ---------------------------------------------------------------------------

/**
 * Judge the finished round, apply the verdict, and queue the follow-up
 * BEFORE the terminal tool result is returned — the queued message then
 * lands in a fresh turn after this run ends (the tool result below is
 * terminal). Returns the terminal tool result text (the round result the
 * model sees, with the progress tail and the re-stated rules).
 */
export async function handleRoundDone(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  run: RalphRun,
  note?: string,
): Promise<{ outcome: RoundOutcome; resultText: string }> {
  const verdict = await judgeRound(
    run,
    pi,
    ctx,
    note?.trim() ||
      "(no report provided by the worker this round — judge from the progress file and your own repository inspection)",
  );
  // A /ralph-stop (or user abort) may have landed while the judge ran:
  // stopRalphRun already persisted the failed end, cleared the footer and
  // queued the wrap-up — do NOT write further verdict side effects.
  if (run.stopRequested) {
    return {
      outcome: {
        verdict: {
          kind: "fail",
          reason: "run stopped while judging",
          via: "judge",
        },
        judgedRound: run.round,
        terminal: true,
        terminalStatus: "failed",
        terminalReason: "stopped while judging",
      },
      resultText:
        "ralphRoundDone: the run was stopped while the harness was judging (user stop or abort) — give the user a brief self-report of the current state.",
    };
  }
  const applied = applyVerdict(run, pi, verdict);
  if (applied.terminal) {
    endRunLedger(
      pi,
      run,
      applied.terminalStatus!,
      applied.terminalStatus === "failed"
        ? `ralph run stopped: ${applied.terminalReason}`
        : undefined,
    );
    clearRalphStatus(ctx);
    if (applied.terminalStatus === "ok") {
      // Pass: the summarizer writes the final report; the follow-up that
      // the model's final turn relays carries it (untrusted fence).
      const reportText = await spawnSummarizer(run, pi);
      applied.followUp = reportText
        ? successReportMessage(
            reportText,
            run.nonce,
            applied.judgedRound,
            run.maxRounds,
          )
        : successNoReportMessage(applied.judgedRound, run.maxRounds);
      if (!reportText) {
        ctx.ui?.notify?.(
          "ralph-loop: summarizer failed — the model will self-report instead.",
          "warning",
        );
      }
    } else {
      ctx.ui?.notify?.(
        `ralph-loop: run stopped — ${applied.terminalReason}`,
        "warning",
      );
    }
    detachRun(run);
  }
  // Every verdict path queues exactly one follow-up (the tool result below
  // is terminal, so the queued message is what restarts the loop / run):
  // next-round instructions on fail, the report on pass, the wrap-up on
  // stop. Queuing AFTER the terminal bookkeeping means the follow-up is
  // always the message the fresh turn starts from.
  if (applied.followUp) {
    sendFollowUp(pi, ctx, applied.followUp);
  }
  const resultText = roundResultText(
    {
      round: applied.judgedRound,
      maxRounds: run.maxRounds,
      outcome:
        verdict.kind === "pass"
          ? "pass"
          : verdict.kind === "strike"
            ? "strike"
            : "fail",
      reason: verdict.reason,
      evidence: "evidence" in verdict ? verdict.evidence : undefined,
      next: applied.followUp
        ? "The next message starts what happens next — follow its instructions."
        : applied.terminalStatus === "ok"
          ? "The run is complete; the final report arrives as a follow-up message."
          : "The run has stopped; give the user your brief self-report.",
    },
    progressTail(run),
  );
  return { outcome: applied, resultText };
}

/** Queue a follow-up message (never throws — a stale session is notified). */
function sendFollowUp(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  text: string,
): void {
  try {
    pi.sendUserMessage(text);
  } catch {
    ctx.ui?.notify?.(
      "ralph-loop: the run's next message could not be delivered (stale session?) — continue manually.",
      "warning",
    );
  }
}

// ---------------------------------------------------------------------------
// In-session: error cascade (turn_end) + aborted stop + compaction reset
// ---------------------------------------------------------------------------

export function handleRalphTurnEnd(
  pi: ExtensionAPI,
  event: TurnEndEvent,
  ctx: ExtensionContext,
): void {
  const run = getActiveRalphRun(ctx.sessionManager);
  if (!run || run.fresh) return; // fresh mode: no in-session turns to police
  const message = event.message as {
    stopReason?: string;
    errorMessage?: string;
  };
  if (message.stopReason === "aborted") {
    stopRalphRun(pi, ctx, run, "the user aborted the run");
    return;
  }
  if (message.stopReason === "error") {
    if (isTokenLimitError(message.errorMessage)) return; // guard owns it
    run.errorCascade += 1;
    run.totalErrorNudges += 1;
    if (
      run.errorCascade > RALPH_ERROR_CASCADE_LIMIT ||
      run.totalErrorNudges >= RALPH_MAX_TOTAL_ERROR_NUDGES
    ) {
      const why =
        run.errorCascade > RALPH_ERROR_CASCADE_LIMIT
          ? `${run.errorCascade} consecutive LLM error turns`
          : `${run.totalErrorNudges} LLM error turns total`;
      stopRalphRun(pi, ctx, run, `error cascade: ${why}`);
      return;
    }
    const nudge = errorNudgeMessage(
      run.errorCascade,
      RALPH_ERROR_CASCADE_LIMIT,
      run.round,
    );
    try {
      pi.sendUserMessage(nudge, { deliverAs: "steer" });
    } catch {
      ctx.ui?.notify?.(
        "ralph-loop: could not deliver the error-cascade nudge (stale session?) — continuing.",
        "warning",
      );
    }
    harnessIntervention(
      ctx,
      `the last turn ended in an error (budget ${RALPH_ERROR_CASCADE_LIMIT} consecutive) — nudging the model to continue round ${run.round}, changing approach if the error persists.`,
    );
    return;
  }
  if (message.stopReason === "stop") {
    // A clean stop (no error) resets the consecutive counter. NOTE: it does
    // NOT mean the round is done — only ralphRoundDone ends a round; a
    // model that goes idle mid-round simply resumes on the next user input.
    run.errorCascade = 0;
  }
}

export function handleRalphSessionCompact(): void {
  // Compaction can land mid-round: reset the consecutive error budget so a
  // pre-compaction error burst does not stack against post-compaction turns.
  for (const run of activeRuns.values()) {
    if (!run.fresh) run.errorCascade = 0;
  }
}

/**
 * Terminal-stop a run from OUTSIDE the verdict path (user stop, abort,
 * error cascade). Persists the failed end, clears the footer, queues the
 * wrap-up, aborts any in-flight fresh child.
 */
export function stopRalphRun(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  run: RalphRun,
  reason: string,
): void {
  if (run.stopRequested) return;
  run.stopRequested = true;
  run.controller.abort(new Error(reason));
  endRunLedger(pi, run, "failed", reason);
  clearRalphStatus(ctx);
  detachRun(run);
  sendFollowUp(
    pi,
    ctx,
    wrapUpMessage(reason, run.round, run.maxRounds, run.command),
  );
  ctx.ui?.notify?.(`ralph-loop: run stopped — ${reason}`, "warning");
}

/**
 * The fresh-mode loop. Runs async after the command returns (the main agent
 * stays idle). Every await is a /ralph-stop checkpoint.
 */
export async function runFreshLoop(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  run: RalphRun,
): Promise<void> {
  const workerName =
    run.command === "ralph-research" ? "RESEARCH" : "EXECUTION";
  const verdicts: string[] = [];
  try {
    while (
      !run.stopRequested &&
      (run.maxRounds === undefined || run.round <= run.maxRounds)
    ) {
      setRalphStatus(ctx, run);
      const { outcome } = await spawnRalphAgent(
        run,
        pi,
        workerName,
        freshWorkerTask({
          nonce: run.nonce,
          command: run.command,
          question: run.question,
          round: run.round,
          maxRounds: run.maxRounds,
          target: run.target,
          verify: run.verifyCmd,
          progressTail: progressTail(run),
          previousVerdicts: verdicts.join(" | "),
        }),
        ralphRoundSpawnTimeoutMs(),
      );
      if (run.stopRequested) break;
      if (!outcome.ok) {
        // A failed worker spawn is an ERROR TURN OF THE SAME ROUND: no
        // round increment, same budgets as the in-session cascade.
        run.errorCascade += 1;
        run.totalErrorNudges += 1;
        ctx.ui?.notify?.(
          `ralph-loop [${workerName} round ${run.round}] failed: ${outcome.error ?? "no output"}`,
          "warning",
        );
        if (
          run.errorCascade > RALPH_ERROR_CASCADE_LIMIT ||
          run.totalErrorNudges >= RALPH_MAX_TOTAL_ERROR_NUDGES
        ) {
          stopRalphRun(
            pi,
            ctx,
            run,
            `error cascade: ${run.errorCascade > RALPH_ERROR_CASCADE_LIMIT ? `${run.errorCascade} consecutive` : `${run.totalErrorNudges} total`} failed worker runs`,
          );
          break;
        }
        continue; // retry the SAME round
      }
      // A clean spawn resets the consecutive counter (fresh-mode analogue
      // of the clean-stop reset).
      run.errorCascade = 0;
      const report = extractRoundReport(outcome.text) ?? outcome.text.trim();
      appendProgress(run, `## Round ${run.round} report\n${report}`);
      const verdict = await judgeRound(run, pi, ctx, report);
      // A /ralph-stop may have landed while the judge ran: stopRalphRun
      // already persisted + followed up; exit without further side effects.
      if (run.stopRequested) return;
      verdicts.push(
        `round ${run.round}: ${verdict.kind === "pass" ? "PASS" : verdict.kind === "strike" ? `INCONCLUSIVE (strike)` : "FAIL"} — ${verdict.reason}`,
      );
      const applied = applyVerdict(run, pi, verdict);
      if (applied.terminal) {
        endRunLedger(
          pi,
          run,
          applied.terminalStatus!,
          applied.terminalStatus === "failed"
            ? `ralph run stopped: ${applied.terminalReason}`
            : undefined,
        );
        clearRalphStatus(ctx);
        if (applied.terminalStatus === "ok") {
          const reportText = await spawnSummarizer(run, pi);
          applied.followUp = reportText
            ? successReportMessage(
                reportText,
                run.nonce,
                applied.judgedRound,
                run.maxRounds,
              )
            : successNoReportMessage(applied.judgedRound, run.maxRounds);
        }
        if (applied.followUp) {
          sendFollowUp(pi, ctx, applied.followUp);
        }
        ctx.ui?.notify?.(
          `ralph-loop: run ${
            applied.terminalStatus === "ok" ? "COMPLETE — " : "stopped — "
          }${applied.terminalReason}`,
          applied.terminalStatus === "ok" ? "info" : "warning",
        );
        detachRun(run);
        break;
      }
      // Continue: run.round already advanced in applyVerdict.
    }
    if (
      !run.stopRequested &&
      run.maxRounds !== undefined &&
      run.round > run.maxRounds
    ) {
      // The loop fell off the end (a fail on the final round already
      // returned terminal via applyVerdict, so this is belt-and-braces).
      stopRalphRun(pi, ctx, run, `max rounds (${run.maxRounds}) reached`);
    }
  } finally {
    clearRalphStatus(ctx);
  }
}

/**
 * The in-session start message (sent as a plain user message — the command
 * handler runs while the agent is idle, so it triggers round 1's turn
 * immediately; no followUp option needed).
 */
export function ralphStartMessage(
  command: RalphCommand,
  question: string,
  run: RalphRun,
): string {
  return startContractMessage(command, question, {
    maxRounds: run.maxRounds,
    verify: run.verifyCmd,
    target: run.target,
    progressPath: run.progressPath,
  });
}

/** Session name for the run (used only when the session is still unnamed). */
export function ralphSessionName(run: RalphRun): string {
  const kind = run.command === "ralph-research" ? "research" : "implement";
  const preview = run.question.replace(/\s+/g, " ").trim().slice(0, 60);
  return `ralph-${kind}: ${preview}`;
}
