// Per-session "dangerous-scope was invoked" flags for gated bash calls.
//
// The permission gate classifies every bash segment; anything outside the
// SAFE_PREFIXES allowlist falls into the catch-all "dangerous" scope (see
// classifyScope in ../permission-gate/index.ts). Whatever the outcome —
// approved at the "Command not on the allowlist — run it?" prompt, auto-allowed
// (session-recall via the dangerous_tool "For this Session" store, or the
// `dangerous: allow` sandbox policy), or denied/blocked — the operator
// wants the session VISIBLY marked, in the TUI footer and in the fleet
// web UI. This module is that shared record: one record per sessionId,
// counting every dangerous-scope invocation and remembering the recent
// ones (command + decision + time).
//
// The command text that gets stored is REDACTED first (redactDangerousCommand
// — a secret-looking VALUE becomes `[redacted]`, the key name stays): this
// file is plain state in $PI_CODING_AGENT_DIR and the same records stream to
// the fleet web UI, so `curl -H "Authorization: bearer sk-…"` must never
// land verbatim anywhere.
//
// Design mirrors pending-prompt-outbox.mjs EXACTLY (it mirrors
// concurrency.mjs): one shared JSON state file in the agent dir, every
// read-modify-write under the SAME proper-lockfile writer
// (updateSettingsFile — sidecar <state file>.lock, independent of
// settings.json.lock). Recycled-pid verdicts are computed in bounded batches
// BEFORE taking that lock and applied to matching record versions inside it;
// dead-pid tolerance + TTL reaping, fail-safe (every op never rejects; a
// failure forfeits the flagging affordance, never
// blocks or slows the command path). Marking is fire-and-forget at every
// call site (`void recordDangerousCall(...)`).
//
// "Owner gone" for a record = the owner pid is DEAD, or the pid has been
// RECYCLED — the process now holding it demonstrably started after the
// record's lastSeen (the owner necessarily started before its last mark,
// so a recycled holder is never the owner; probe failures degrade to
// plain liveness, see pidStartedAfter in concurrency.mjs). Gone-owner
// records survive DANGEROUS_DEAD_GRACE_MS past lastSeen (an operator may
// still be looking at the fleet), then are reaped; the TTL reaps
// everything older regardless of the owner verdict — the same bounded
// backstop the outbox keeps against the probe's tolerance-window blind
// spot. The rule is the exported isDangerousCallOwnerGone (single
// implementation, no drift) with ASYNC TWINS using non-blocking batch
// probes, so the 1 Hz webui fleet path never blocks the event loop.
//
// LOCATION: _shared/ must stay under .pi/extensions/ so jiti-loaded TS
// extensions can import it (same constraint as concurrency.mjs).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./little-coder-settings.mjs";
import { updateSettingsFile } from "./settings-write.mjs";
import {
  pidAlive,
  pidStartedAfter,
  pidStartedAfterAsync,
  pidStartedAfterBatch,
  pidStartedAfterBatchAsync,
} from "./concurrency.mjs";

// Fire-and-forget state writes are shared through a global symbol so a drain
// sees writes from every copy of this module (including copies created by
// vitest's vi.resetModules()). The set is emptied as each write settles.
const pendingDangerousCallWritesKey = Symbol.for(
  "little-coder.dangerous-call-writes.pending",
);

/** @type {Set<Promise<unknown>>} */
const pendingDangerousCallWrites =
  Reflect.get(globalThis, pendingDangerousCallWritesKey) ?? new Set();
Reflect.set(
  globalThis,
  pendingDangerousCallWritesKey,
  pendingDangerousCallWrites,
);

// Serialize RMWs per state file within this process as well as across
// processes. The settings writer's retry budget is intentionally small;
// without this queue, a burst of fire-and-forget marks can exhaust it before
// every mark gets its turn. The global symbol makes the queue shared by all
// jiti module copies, just like the drain set above.
const dangerousCallWriteQueuesKey = Symbol.for(
  "little-coder.dangerous-call-write-queues",
);

/** @type {Map<string, Promise<unknown>>} */
const dangerousCallWriteQueues =
  Reflect.get(globalThis, dangerousCallWriteQueuesKey) ?? new Map();
Reflect.set(globalThis, dangerousCallWriteQueuesKey, dangerousCallWriteQueues);

/**
 * Run one locked RMW after earlier writes for the same state file. Probes
 * have already completed before this function is called.
 * @template T
 * @param {string} path
 * @param {() => Promise<T>} write
 * @returns {Promise<T>}
 */
function enqueueDangerousCallWrite(path, write) {
  const previous = dangerousCallWriteQueues.get(path) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(write);
  dangerousCallWriteQueues.set(path, current);
  const cleanup = () => {
    if (dangerousCallWriteQueues.get(path) === current) {
      dangerousCallWriteQueues.delete(path);
    }
  };
  void current.then(cleanup, cleanup);
  return current;
}

/**
 * Retain one fire-and-forget dangerous-call write until it settles. The
 * permission gate calls this at its markDangerousCall boundary; the command
 * path still does not await the write.
 * @param {Promise<unknown>} write
 */
export function trackDangerousCallWrite(write) {
  // Normalize thenables (and tolerate a mock returning undefined) while
  // preserving the identity of native promises.
  const tracked = Promise.resolve(write);
  pendingDangerousCallWrites.add(tracked);
  // Handle both outcomes: recordDangerousCall currently resolves with
  // {ok:false} on failure, but a mocked/alternate writer may reject. The
  // rejection handler also prevents an unhandled rejection from cleanup.
  void tracked.then(
    () => pendingDangerousCallWrites.delete(tracked),
    () => pendingDangerousCallWrites.delete(tracked),
  );
}

/**
 * Drain all fire-and-forget dangerous-call writes tracked so far. Writes
 * added while draining are included as well. This is a test-cleanup seam;
 * production command paths remain fire-and-forget and never await it.
 * @returns {Promise<void>}
 */
export async function drainDangerousCallWrites() {
  while (pendingDangerousCallWrites.size > 0) {
    // recordDangerousCall never rejects in production. allSettled keeps the
    // cleanup helper safe for an alternate/rejected writer as well.
    await Promise.allSettled([...pendingDangerousCallWrites]);
  }
}

/** State file name (sibling of settings.json in the agent dir). */
export const DANGEROUS_CALLS_STATE_FILE = "little-coder-dangerous-calls.json";

/**
 * TTL PAST WHICH a record is reaped regardless of owner state (same
 * bounded-backstop role as PENDING_PROMPT_TTL_MS in the outbox — including
 * against the recycled-pid tolerance-window ghost). Counting continues on
 * a reaped record by starting fresh (firstSeen resets) — acceptable: the
 * flag is an affordance, and a session that has not made a dangerous call
 * in 7 days has effectively reset.
 */
export const DANGEROUS_CALL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a GONE-owner (dead or recycled pid) record survives past its
 * lastSeen before the reaper drops it. The fleet view is only useful
 * while a member is live (dead pids never render), but the short grace
 * keeps a just-crashed record readable to a snapshot mid-flight.
 */
export const DANGEROUS_DEAD_GRACE_MS = 60 * 60 * 1000;

/** lastCommand / recent[].command truncation (display payload, not an archive). */
export const DANGEROUS_COMMAND_MAX_CHARS = 240;

/** Marker that replaces every secret-looking VALUE the redactor finds. */
export const DANGEROUS_SECRET_REDACTION = "[redacted]";

// Nested shell scanning is recursive and each level may allocate slices and
// replacement strings. Keep both dimensions bounded: deeply nested input must
// not turn into exponential work or a multi-gigabyte display string.
const MAX_NESTED_RECURSION_DEPTH = 32;
const MAX_REDACTION_WORK_CHARS = 2_000_000;
const createRedactionBudget = () => ({
  remaining: MAX_REDACTION_WORK_CHARS,
  // Memoize recursive inner commands by depth and exact text. Repeated
  // substitutions are common in generated shell commands; rescanning the same
  // inner command for every occurrence wastes most of the fixed-point budget.
  innerCache: new Map(),
  cachedChars: 0,
});
const nestedRedactionOverflow = () => ({
  text: DANGEROUS_SECRET_REDACTION,
  restore: (value) => value,
});

/**
 * Keyword alternation for a SECRET-ISH KEY (case-insensitive everywhere).
 * Deliberately narrow: a bare word like `key` or `auth` would redact half of
 * the sane commands in the world; the reviewed vocabulary is what actually
 * carries a credential (`token`, `password`, `api_key`, …).
 */
const SECRET_KEYWORD =
  "(?:authorization|bearer|token|api[-_]?key|password|passwd|secret|credential)";

/**
 * A KEY token containing a secret keyword, tolerant of the decorations real
 * commands wear: `token`, `access_token`, `X-Api-Key`, `--password`,
 * `AWS_SECRET_ACCESS_KEY`, `"token"`. Punctuation that ENDS a value (`=`,
 * `:`, quotes, `,`, `&`, `;`, parens, whitespace) can never be part of the
 * key, which is what keeps the value region unambiguous.
 */
const SECRET_KEY = `[^\\s"':;,&()=]*${SECRET_KEYWORD}[^\\s"':;,&()=]*`;
/** Same, but requiring the dashed CLI-flag form (`--token`, `--password=…`). */
const SECRET_FLAG = `-{1,2}[^\\s"':;,&()=]*${SECRET_KEYWORD}[^\\s"':;,&()=]*`;
/** The Authorization/Bearer HEADER spelling (the space-separated form). */
const SECRET_HEADER = `[A-Za-z0-9_.]*(?:authorization|bearer)[A-Za-z0-9_.-]*`;
/** One bare (unquoted) shell word character, excluding operators. */
const UNQUOTED_VALUE_CHAR = "[^\\s\"\\\\';|&<>()\\x60]";
const UNQUOTED_VALUE = `${UNQUOTED_VALUE_CHAR}+`;
const URL_USERNAME_CHAR = "[^/\\s:@\"';|&<>()\\x60]";
const URL_PASSWORD_CHAR = "[^/\\s@\"';|&<>()\\x60]";
const DOUBLE_QUOTED_WORD = `(?:"(?:\\\\[\\s\\S]|[^"\\\\])*(?:\\\\)?(?:"|$))`;
const SINGLE_QUOTED_WORD = `(?:'(?:\\\\[\\s\\S]|[^'\\\\])*(?:\\\\)?(?:'|$))`;

/**
 * A dashed secret option followed by ONE shell word. The word may contain
 * concatenated quotes and escaped whitespace; an unterminated quote extends
 * to the end of the command, so a truncated display can never expose a raw
 * fragment. Header spellings keep the older passes below because their
 * values may contain several words.
 */
const SECRET_FLAG_VALUE = new RegExp(
  `(^|[^A-Za-z0-9_-])((?:${SECRET_FLAG})(?:[ \\t]*=[ \\t]*|[ \\t]+))((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${UNQUOTED_VALUE_CHAR})+)`,
  "gi",
);

/**
 * The redaction passes, IN ORDER (each one a single documented regex, all
 * case-insensitive, all global, all idempotent — the output contains no
 * VALUE for a later pass to re-discover):
 *
 *  A. secret key INSIDE a quoted region → mask everything to the closing
 *     quote. A header value is a MULTI-WORD region (`-H "Authorization:
 *     bearer abc"` — a space-separated scheme + credential), so the value
 *     runs to the quote, not to the next space.
 *  B. secret key with a QUOTED value (`--password="p q"`) → mask the whole
 *     quoted region, spaces included.
 *  C1. `key=value` / `key: value` (the generic assignment, incl. the query
 *     form `?access_token=…` and the env form `API_KEY=…`).
 *  C2. the SPACE-separated form, restricted to the unambiguous spellings —
 *     a dashed CLI flag (`--token abc` or `--token "abc def"`) or an
 *     Authorization/Bearer header — so that ordinary prose with the word
 *     "credentials" in it ("git commit -m \"update credentials docs\"") is
 *     NOT rewritten.
 *  C3. curl `-u user:password` (and URL userinfo) passwords; these are
 *     handled by the narrowly scoped passes below.
 *  D. generic long-token heuristic: a standalone 32+ char run of
 *     [A-Za-z0-9_-] (an opaque key/jwt) keeps its first 4 chars and becomes
 *     `abcd…[redacted]`, so an operator can still tell WHICH credential was
 *     exposed without the payload being readable.
 *
 * Known, accepted over-redaction (the payload is a DISPLAY badge, so the
 * bias is deliberately toward masking): a quoted message that happens to
 * contain `token:` / `secret:` rewrites its tail (`echo token: hello`), and
 * an ordinary 32+ char path segment / branch name is abbreviated by D.
 */
// Quote events let the redactor answer many callback lookups without
// rescanning the whole command for every regex match. Each event describes
// the quote state immediately after that character; closing events have a
// null quote. Opening events are updated with their matching close offset.
// Nested redaction temporarily switches to an inner command string.  A
// single source/events slot would therefore rebuild the outer command's
// events after every substitution (quadratic on many substitutions).  Keep
// the small per-command event lists in a map for the duration of one pass;
// the top-level pass clears them before starting and in `finally`.
const quoteContextCache = new Map();

const buildQuoteEvents = (text) => {
  const events = [];
  let quote = null;
  let open = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        if (open) open.closeIndex = i;
        open = null;
        events.push({ index: i, quote: null, closeIndex: -1 });
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (quote === '"') {
        const next = text[i + 1];
        escaped =
          next === "$" ||
          next === "`" ||
          next === '"' ||
          next === "\\" ||
          next === "\n";
      } else {
        escaped = true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        if (open) open.closeIndex = i;
        open = null;
        events.push({ index: i, quote: null, closeIndex: -1 });
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      open = { index: i, quote: ch, closeIndex: -1 };
      events.push(open);
    }
  }
  return events;
};

const COMMAND_START =
  /(?:^|&&|\|\||[;|\n])\s*(?:(?:sudo|command)\s+|env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)*([A-Za-z0-9_./-]+)/g;

// Command separators inside an earlier quoted argument are prose, not shell
// boundaries. Blank those spans before finding the command that owns the
// quote currently being inspected.
const maskQuotedText = (text) => {
  let out = "";
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out += " ";
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        const next = text[i + 1];
        if (
          next === "$" ||
          next === "`" ||
          next === '"' ||
          next === "\\" ||
          next === "\n"
        ) {
          out += " ";
          i++;
        }
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
    } else if (ch === "\\") {
      out += " ";
      if (i + 1 < text.length) {
        out += " ";
        i++;
      }
    } else out += ch;
  }
  return out;
};

/** Whether the quote opens an echo/printf argument or a git commit message. */
const isProseCommandPrefix = (before) => {
  const masked = maskQuotedText(before);
  let command = null;
  let tail = "";
  for (const match of masked.matchAll(COMMAND_START)) {
    command = match[1].split("/").pop();
    tail = masked.slice(match.index + match[0].length);
  }
  if (command === "echo" || command === "printf") return true;
  if (command !== "git") return false;
  const words = tail.trim().split(/\s+/).filter(Boolean);
  if (!words.includes("commit")) return false;
  const current = tail.trimEnd().split(/\s+/).pop() ?? "";
  return (
    current === "-m" || current === "--message" || current === "--message="
  );
};

/** Shell quote context at an offset, including the enclosing close quote. */
const shellQuoteContextAt = (text, index) => {
  let events = quoteContextCache.get(text);
  if (!events) {
    events = buildQuoteEvents(text);
    quoteContextCache.set(text, events);
  }
  let lo = 0;
  let hi = events.length;
  // The current character is not part of the prefix, so only events before
  // `index` contribute to its context.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].index < index) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return null;
  const event = events[lo - 1];
  if (!event.quote) return null;
  // Computing the prefix and both classifications eagerly is expensive for
  // commands with thousands of quote events. Most callers only need to know
  // whether a quote exists, so defer the slices/regex work until a caller
  // actually asks for `nested` or `prose`. The event caches the result for
  // subsequent lookups at the same source offset.
  let before;
  const getBefore = () => {
    if (before === undefined) {
      before =
        text.length > 4096
          ? nestedPrefixBefore(text, event.index)
          : text.slice(0, event.index);
    }
    return before;
  };
  return {
    quote: event.quote,
    quoteStart: event.index,
    get nested() {
      if (event.nested === undefined)
        event.nested = isNestedShellPrefix(getBefore());
      return event.nested;
    },
    get prose() {
      if (event.prose === undefined)
        event.prose = isProseCommandPrefix(getBefore());
      return event.prose;
    },
    closeIndex: event.closeIndex,
  };
};

/**
 * True when `index` is inside a quoted prose argument, rather than in the
 * option position of a command. Nested `sh -c`/`eval` strings are the
 * exception: their contents are commands and must still be redacted.
 */
const isQuotedProseAt = (text, index) => {
  const context = shellQuoteContextAt(text, index);
  return context !== null && !context.nested;
};

const isExplicitProseAt = (text, index) =>
  shellQuoteContextAt(text, index)?.prose === true;

const SECRET_PATTERNS = [
  {
    re: new RegExp(
      `(["'])([^"']*?${SECRET_KEY}\\s*["']?\\s*[=:]\\s*["']?\\s*)[^"']*\\1`,
      "gi",
    ),
    rep: (match, quote, head, offset, source) => {
      // In a nested sh -c/eval string the outer quote belongs to the shell
      // command, not to the credential. Masking through its close would
      // discard the rest of the nested command (including its URL).
      const context = shellQuoteContextAt(source, offset + 1);
      if (context?.nested || context?.prose) return match;
      return `${quote}${head}${DANGEROUS_SECRET_REDACTION}${quote}`;
    },
  },
  {
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])(${SECRET_KEY}\\s*(?:[=:])\\s*)(["'])(?:"[^"]*"|'[^']*'|[^"']*)\\3`,
      "gi",
    ),
    rep: (match, lead, head, _value, offset, source) =>
      isExplicitProseAt(source, offset + lead.length)
        ? match
        : `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])(${SECRET_KEY}[ \\t]*(?:[=:])[ \\t]*)(${UNQUOTED_VALUE})`,
      "gi",
    ),
    rep: (match, lead, head, _value, offset, source) =>
      isQuotedProseAt(source, offset + lead.length)
        ? match
        : `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    // A dashed option/header with a QUOTED, space-separated value:
    // --token "abc def" (the quotes are shell syntax, not part of the
    // credential). Keep the option name and remove the whole value.
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])(${SECRET_HEADER}[ \\t]+)(["'])(?:\\\\[\\s\\S]|(?!\\3)[^\\\\])*\\3`,
      "gi",
    ),
    rep: (match, lead, head, _quote, offset, source) =>
      isQuotedProseAt(source, offset + lead.length)
        ? match
        : `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    re: new RegExp(
      `(^|[^A-Za-z0-9_-])((?:${SECRET_FLAG}|${SECRET_HEADER})[ \\t]+)(${UNQUOTED_VALUE})`,
      "gi",
    ),
    rep: (match, lead, head, _value, offset, source) =>
      isQuotedProseAt(source, offset + lead.length)
        ? match
        : `${lead}${head}${DANGEROUS_SECRET_REDACTION}`,
  },
  {
    re: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g,
    rep: (run) => `${run.slice(0, 4)}…${DANGEROUS_SECRET_REDACTION}`,
  },
];

// Cheap trigger checks avoid running the expensive keyword regexes over a
// large command that contains no possible secret at all. The long-token pass
// has its own trigger because it does not require a secret key name.
const SECRET_KEYWORD_TEST = new RegExp(SECRET_KEYWORD, "i");
const LONG_TOKEN_TEST = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/;

// curl's -u/--user option is user:password, not a SECRET_KEY assignment.
// Restrict this pass to actual curl command segments so an unrelated -u
// option elsewhere in a chained command keeps its narrow, old behavior.
const CURL_SEGMENT =
  /(^|&&|\|\||[;|&\n]|['"]|\b(?:then|do|else|elif|if|while|until)\s+|!\s+)([ \t]*(?:(?:sudo|command)[ \t]+|env[ \t]+(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|\n]+[ \t]+)*)*(?:eval[ \t]+)?)((?:[^\s;&|\n]*\/)?curl\b(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^;&|\n]|&(?=[>\d-]))*)/gi;
const CURL_USER_VALUE = new RegExp(
  `(^|[\\s;])((?:-u[ \\t]*=?|--user(?:[ \\t]+|=)))((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${UNQUOTED_VALUE_CHAR})+)`,
  "gi",
);

// An attached curl-style header (-HAuthorization:Bearer) is one shell
// word, so the generic space-separated header pass cannot see it. Consume
// the header word and any following non-URL, non-option value words; the
// latter covers the common unquoted `Bearer secret` spelling while leaving
// the request URL and subsequent options intact.
const ATTACHED_HEADER_VALUE = new RegExp(
  `(^|[\\s;])((?:-H(?=[A-Za-z0-9_.-])|-H[ \\t]*=[ \\t]*|--header[ \\t]*=[ \\t]*))((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${UNQUOTED_VALUE_CHAR})+(?:[ \\t]+(?!(?:--?[A-Za-z]|[A-Za-z][A-Za-z0-9+.-]*:\\/\\/))${UNQUOTED_VALUE_CHAR}+)*)`,
  "gi",
);

const redactAttachedHeaderValue = (lead, flag, rawValue) => {
  const decoded = decodeShellWord(rawValue);
  const colon = decoded.value.indexOf(":");
  if (colon < 0) return null;
  return `${lead}${flag}${decoded.value.slice(0, colon)}:${DANGEROUS_SECRET_REDACTION}`;
};

// A nested shell string also needs the multi-word header grammar. The
// ordinary quoted-header pass deliberately treats the outer quote as prose;
// this pass is active only when that quote belongs to sh -c/eval.
const NESTED_HEADER_VALUE = new RegExp(
  `(^|[\\s;])((?:-H|--header)[ \\t]+)((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${UNQUOTED_VALUE_CHAR})+(?:[ \\t]+(?!(?:--?[A-Za-z]|[A-Za-z][A-Za-z0-9+.-]*:\\/\\/))${UNQUOTED_VALUE_CHAR}+)*)`,
  "gi",
);

// URL userinfo is scheme://username:password@host. Keep the scheme and
// username as useful context, but never persist the password.
const URL_USERINFO = new RegExp(
  `\\b([A-Za-z][A-Za-z0-9+.-]*:\\/\\/)((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${URL_USERNAME_CHAR})+):((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${URL_PASSWORD_CHAR})+)(@|$)`,
  "g",
);
// A URL can be one double- or single-quoted shell word. In that form the
// opening quote precedes the scheme, so the ordinary userinfo expression
// cannot see the space in a password as part of the same word. Keep the
// opening quote and consume through the userinfo delimiter; the host and
// closing quote remain untouched. The password backreference stops only at
// the matching outer quote, so spaces, operators, and the other quote are
// literal password characters rather than premature match boundaries.
const QUOTED_URL_USERINFO = new RegExp(
  `(["'])(\\b[A-Za-z][A-Za-z0-9+.-]*:\\/\\/)((?:${DOUBLE_QUOTED_WORD}|${SINGLE_QUOTED_WORD}|\\\\[\\s\\S]|${URL_USERNAME_CHAR})+):((?:\\\\[\\s\\S]|(?!\\1)[^@])+?)(@|$)`,
  "g",
);

const decodeDoubleQuotedFragment = (raw) => {
  let value = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "$" || next === "`" || next === '"' || next === "\\") {
        value += next;
        i++;
        continue;
      }
      if (next === "\n") {
        i++;
        continue;
      }
    }
    value += raw[i];
  }
  return value;
};

const encodeSubstitutionInner = (value, quote) => {
  if (quote !== '"') return value;
  // Canonicalize before escaping. This is the inverse of the decoder above,
  // so applying it to an already escaped fragment does not add another layer
  // of backslashes on every fixed-point pass.
  return decodeDoubleQuotedFragment(value)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"');
};

/** Decode the escapes accepted by bash's ANSI-C $'...' quoting. */
const decodeAnsiCEscape = (raw, slash) => {
  const next = raw[slash + 1];
  if (next === undefined) return { value: "\\", end: slash + 1 };
  const simple = {
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
  };
  if (Object.hasOwn(simple, next)) {
    return { value: simple[next], end: slash + 2 };
  }
  if (next === "x" || next === "u" || next === "U") {
    const max = next === "x" ? 2 : next === "u" ? 4 : 8;
    const min = next === "x" ? 1 : max;
    let end = slash + 2;
    while (
      end < raw.length &&
      end < slash + 2 + max &&
      /[0-9A-Fa-f]/.test(raw[end])
    )
      end++;
    if (end - (slash + 2) >= min) {
      const codePoint = Number.parseInt(raw.slice(slash + 2, end), 16);
      if (codePoint <= 0x10ffff) {
        return { value: String.fromCodePoint(codePoint), end };
      }
    }
  }
  if (next >= "0" && next <= "7") {
    let end = slash + 1;
    while (end < raw.length && end < slash + 4 && /[0-7]/.test(raw[end])) end++;
    return {
      value: String.fromCharCode(Number.parseInt(raw.slice(slash + 1, end), 8)),
      end,
    };
  }
  // Bash preserves the backslash for an unknown ANSI-C escape.
  return { value: `\\${next}`, end: slash + 2 };
};

/** Decode one shell word, including concatenated and ANSI-C quote fragments. */
const decodeShellWord = (raw) => {
  let value = "";
  let quote = null;
  let sawQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === null && ch === "$" && raw[i + 1] === "'") {
      sawQuote = true;
      i += 2;
      while (i < raw.length) {
        if (raw[i] === "'") break;
        if (raw[i] === "\\") {
          const decoded = decodeAnsiCEscape(raw, i);
          value += decoded.value;
          i = decoded.end;
          continue;
        }
        value += raw[i];
        i++;
      }
      if (i < raw.length) i++; // closing quote
      i--; // the outer loop advances past the closing quote
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else value += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          value += next;
          i++;
          continue;
        }
        if (next === "\n") {
          i++;
          continue;
        }
      }
      value += ch;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < raw.length) {
        const next = raw[i + 1];
        if (next !== "\n") value += next;
        i++;
      } else value += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      sawQuote = true;
    } else value += ch;
  }
  return { value, sawQuote };
};

const quoteCurlUsername = (username, raw, sawQuote) => {
  const first = raw[0];
  const last = raw[raw.length - 1];
  let quote = first === "'" || first === '"' ? first : sawQuote ? '"' : "";
  if (quote === "'" && first !== last) quote = '"';
  if (quote === "'" && username.includes("'")) quote = '"';
  if (!quote && /[\s"'\\]/.test(username)) quote = '"';
  if (!quote) return `${username}:${DANGEROUS_SECRET_REDACTION}`;
  // Backslashes are literal inside single quotes. Escaping them there on
  // every pass would make the fixed-point redactor grow exponentially.
  const escaped =
    quote === "'"
      ? username
      : username.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`);
  return `${quote}${escaped}:${DANGEROUS_SECRET_REDACTION}${quote}`;
};

const encodeDoubleQuotedShell = (value) =>
  value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`");

const encodeSingleQuotedShell = (value) => value.replaceAll("'", "'\\''");

const isSingleQuotedShellWord = (raw) => {
  let i = 0;
  let sawQuote = false;
  while (i < raw.length) {
    if (raw[i] !== "'") return false;
    sawQuote = true;
    i++;
    while (i < raw.length && raw[i] !== "'") i++;
    if (i >= raw.length) return false;
    i++;
    if (i < raw.length) {
      if (raw[i] === "\\" && raw[i + 1] === "'") i += 2;
      else if (raw[i] !== "'") return false;
    }
  }
  return sawQuote;
};

const nestedPrefixBefore = (text, index) => {
  const start = Math.max(0, index - 1024);
  // The sentinel prevents a suffix that begins in the middle of a prose
  // argument from being mistaken for the start of a command.
  return start === 0 ? text.slice(0, index) : `x${text.slice(start, index)}`;
};

const NESTED_WORD = `(?:"(?:\\\\[\\s\\S]|[^"\\\\])*"|'(?:\\\\[\\s\\S]|[^'\\\\])*'|\\\\[\\s\\S]|\\S+)`;
const NESTED_SHELL_PREFIX = new RegExp(
  `(?:^|&&|\\|\\||[;|\\n])\\s*(?:(?:sudo|command)\\s+|env\\s+(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*)*(?:(?:\\S*/)?(?:sh|bash|zsh|ksh)(?:\\s+--)?(?:\\s+-[^\\s]*)*\\s+-[^\\s]*c[^\\s]*(?:\\s+--)?|eval)(?:\\s+${NESTED_WORD})*\\s*$`,
  "i",
);
const isNestedShellPrefix = (before) => NESTED_SHELL_PREFIX.test(before);

const shellWordEnd = (text, start) => {
  let quote = null;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (quote === '"') {
        const next = text[i + 1];
        escaped =
          next === "$" ||
          next === "`" ||
          next === '"' ||
          next === "\\" ||
          next === "\n";
      } else {
        escaped = true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch) || ">;<&|".includes(ch)) return i;
  }
  return text.length;
};

const commandSubstitutionEnd = (text, open) => {
  let depth = 1;
  let quote = null;
  let escaped = false;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
};

const backtickSubstitutionEnd = (text, start) => {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "`") return i;
  }
  return -1;
};

const redactNestedInner = (text, depth, budget) => {
  const charge = text.length * 4;
  if (budget.remaining < charge) return DANGEROUS_SECRET_REDACTION;
  let cache = budget.innerCache.get(depth);
  if (!cache) {
    cache = new Map();
    budget.innerCache.set(depth, cache);
  }
  if (cache.has(text)) {
    // Charge the same nominal work as an uncached recursive call, while
    // avoiding its regex and nested-scanner work.
    budget.remaining -= charge;
    return cache.get(text);
  }
  const redacted = redactDangerousCommandInner(text, depth, budget);
  // Do not reuse an overflow result: a later call may have more budget left.
  // Bound the memo itself as well as the regex work; large unique nested
  // inputs must not turn the cache into another unbounded allocation.
  if (
    redacted !== DANGEROUS_SECRET_REDACTION &&
    budget.cachedChars + text.length + redacted.length <=
      MAX_REDACTION_WORK_CHARS
  ) {
    cache.set(text, redacted);
    budget.cachedChars += text.length + redacted.length;
  }
  return redacted;
};

/** Redact command strings passed to sh -c/eval before scanning the outer text. */
const redactNestedShellCommands = (text, depth, budget) => {
  if (depth >= MAX_NESTED_RECURSION_DEPTH)
    return { text, restore: (value) => value };
  const replacements = [];
  const outChunks = [];
  let outLength = 0;
  const appendOut = (value) => {
    if (value.length === 0) return;
    outChunks.push(value);
    outLength += value.length;
  };
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const substitution = ch === "`" || (ch === "$" && text[i + 1] === "(");
    if (substitution) {
      const context = shellQuoteContextAt(text, i);
      const close =
        ch === "`"
          ? backtickSubstitutionEnd(text, i)
          : commandSubstitutionEnd(text, i + 1);
      if (close >= 0) {
        // Single quotes make both forms literal. Skip the complete span so
        // nested literal substitutions are not rescanned exponentially.
        if (context?.quote === "'") {
          i = close + 1;
          continue;
        }
        const innerStart = ch === "`" ? i + 1 : i + 2;
        const rawInner = text.slice(innerStart, close);
        if (budget.remaining < rawInner.length * 4)
          return nestedRedactionOverflow();
        const inner =
          context?.quote === '"'
            ? decodeDoubleQuotedFragment(rawInner)
            : rawInner;
        const redacted = redactNestedInner(inner, depth + 1, budget);
        const raw = text.slice(i, close + 1);
        const encoded =
          redacted === inner
            ? raw
            : ch === "`"
              ? `\`${encodeSubstitutionInner(redacted, context?.quote)}\``
              : `$(${encodeSubstitutionInner(redacted, context?.quote)})`;
        // Protect even an unchanged substitution while outer passes run.
        // A secret-valued substitution then disappears with its placeholder;
        // otherwise restore the exact executable command afterwards.
        const token = `\u0002${replacements.length}\u0003`;
        replacements.push({ token, value: encoded });
        appendOut(text.slice(cursor, i));
        appendOut(token);
        cursor = close + 1;
        i = close + 1;
        continue;
      }
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch !== "'" && ch !== '"') {
      i++;
      continue;
    }
    // Quotes inside an enclosing quoted argument are prose, not a new
    // nested command boundary. The nested scanner jumps over a recognized
    // command word as a whole, so this does not skip its inner quotes.
    if (shellQuoteContextAt(text, i)) {
      i++;
      continue;
    }
    if (!isNestedShellPrefix(nestedPrefixBefore(text, i))) {
      i++;
      continue;
    }
    const wordEnd = shellWordEnd(text, i);
    const raw = text.slice(i, wordEnd);
    const decoded = decodeShellWord(raw).value;
    if (budget.remaining < decoded.length * 4) return nestedRedactionOverflow();
    const redacted = redactNestedInner(decoded, depth + 1, budget);
    const simpleSingle = isSingleQuotedShellWord(raw);
    const encoded = simpleSingle
      ? `'${encodeSingleQuotedShell(redacted)}'`
      : `"${encodeDoubleQuotedShell(redacted)}"`;
    const token = `\u0002${replacements.length}\u0003`;
    replacements.push({
      token,
      value: redacted === decoded ? raw : encoded,
    });
    appendOut(text.slice(cursor, i));
    appendOut(token);
    cursor = wordEnd;
    i = wordEnd;
  }
  const replacementByToken = new Map(
    replacements.map(({ token, value }) => [token, value]),
  );
  const restore = (value) => {
    // Replacement values can themselves contain placeholders in malformed
    // nested input. Preserve the old sequential semantics for that rare case;
    // the common path below restores all placeholders in one linear scan.
    if (replacements.some(({ value }) => value.includes("\u0002"))) {
      // The sequential fallback is only for placeholders embedded in malformed
      // replacement text. Bound its quadratic worst case before entering it.
      if (value.length * replacements.length > MAX_REDACTION_WORK_CHARS)
        return DANGEROUS_SECRET_REDACTION;
      for (const { token, value: replacement } of replacements) {
        if (value.includes(token)) {
          const occurrences = value.split(token).length - 1;
          if (
            value.length + occurrences * replacement.length >
            MAX_REDACTION_WORK_CHARS
          )
            return DANGEROUS_SECRET_REDACTION;
        }
        value = value.replaceAll(token, replacement);
      }
      return value.length <= MAX_REDACTION_WORK_CHARS
        ? value
        : DANGEROUS_SECRET_REDACTION;
    }

    const chunks = [];
    let outputLength = 0;
    let cursor = 0;
    const append = (part) => {
      if (part.length === 0) return true;
      chunks.push(part);
      outputLength += part.length;
      return outputLength <= MAX_REDACTION_WORK_CHARS;
    };
    // Scan placeholders directly instead of allocating a control-character
    // regular expression (and instead of replacing one token at a time).
    let searchFrom = 0;
    while (searchFrom < value.length) {
      const start = value.indexOf("\u0002", searchFrom);
      if (start < 0) break;
      let end = start + 1;
      while (end < value.length && value[end] >= "0" && value[end] <= "9")
        end++;
      if (end === start + 1 || value[end] !== "\u0003") {
        searchFrom = start + 1;
        continue;
      }
      const token = value.slice(start, end + 1);
      const replacement = replacementByToken.get(token);
      searchFrom = end + 1;
      if (replacement === undefined) continue;
      if (!append(value.slice(cursor, start)) || !append(replacement))
        return DANGEROUS_SECRET_REDACTION;
      cursor = end + 1;
    }
    if (!append(value.slice(cursor))) return DANGEROUS_SECRET_REDACTION;
    return chunks.join("");
  };
  appendOut(text.slice(cursor));
  if (outLength > MAX_REDACTION_WORK_CHARS) return nestedRedactionOverflow();
  return { text: outChunks.join(""), restore };
};

// Shell quote removal also applies to option names, including concatenated
// fragments such as --to''ken. Decode each shell word before the value passes
// so those spellings cannot be mistaken for prose. Dynamic substitutions are
// left for the command-substitution scanner to handle as a complete value.
const OPTION_NAME = /^-{1,2}[A-Za-z0-9_][A-Za-z0-9_.:=@/+=-]*$/;
const SECRET_ASSIGNMENT_NAME = new RegExp(`^(?:${SECRET_KEY})$`, "i");
const SECRET_OPTION_NAME = new RegExp(`^(?:${SECRET_FLAG})$`, "i");
const unquotedEquals = (raw) => {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "=") return i;
  }
  return -1;
};
const normalizeQuotedOptionWords = (text) => {
  let out = "";
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i]) || text[i] === ";") {
      i++;
      continue;
    }
    const end = shellWordEnd(text, i);
    if (end <= i) {
      i++;
      continue;
    }
    const raw = text.slice(i, end);
    const decoded = decodeShellWord(raw).value;
    const equals = decoded.indexOf("=");
    const name = equals < 0 ? decoded : decoded.slice(0, equals);
    const rawEquals = unquotedEquals(raw);
    const rawName = rawEquals < 0 ? raw : raw.slice(0, rawEquals);
    const wholeQuoted =
      raw.length > 1 &&
      (raw[0] === "'" || raw[0] === '"') &&
      raw[raw.length - 1] === raw[0];
    const quotedName = /["']/.test(rawName);
    const attachedCurlValue = rawEquals < 0 && /^-u["']/.test(raw);
    const secretOption =
      OPTION_NAME.test(name) && SECRET_OPTION_NAME.test(name);
    const secretAssignment = equals >= 0 && SECRET_ASSIGNMENT_NAME.test(name);
    if (
      (OPTION_NAME.test(name) || secretAssignment) &&
      !raw.includes("$(") &&
      !raw.includes("`") &&
      !attachedCurlValue &&
      (wholeQuoted || quotedName || secretOption || secretAssignment) &&
      !isExplicitProseAt(text, i)
    ) {
      const value = equals < 0 ? "" : decoded.slice(equals + 1);
      const replacement =
        rawEquals >= 0
          ? `${name}=${raw.slice(rawEquals + 1)}`
          : /\s/.test(value)
            ? `${name}="${encodeDoubleQuotedShell(value)}"`
            : decoded;
      if (replacement !== raw) {
        out += text.slice(cursor, i) + replacement;
        cursor = end;
      }
    }
    i = end;
  }
  return out + text.slice(cursor);
};

const redactCurlUserValue = (match, lead, flag, rawValue) => {
  if (typeof rawValue !== "string") return match;
  const decoded = decodeShellWord(rawValue);
  const colon = decoded.value.indexOf(":");
  if (colon < 0) return match;
  const username = decoded.value.slice(0, colon);
  return `${lead}${flag}${quoteCurlUsername(
    username,
    rawValue,
    decoded.sawQuote,
  )}`;
};

/**
 * Redact secret-looking values out of a command about to be PERSISTED (and
 * streamed to the fleet web UI). Total by construction: non-strings and the
 * empty string come back as "", anything else runs through every pass;
 * malformed quoting is handled conservatively.
 *
 * The key NAME is always kept — the badge's job is to tell the operator
 * WHICH command was dangerous, only its credential is stripped.
 * @param {unknown} text
 * @returns {string}
 */
export function redactDangerousCommand(text) {
  if (typeof text !== "string" || text === "") return "";
  try {
    const budget = createRedactionBudget();
    let out = redactDangerousCommandInner(text, 0, budget);
    // A few malformed shell strings can expose another quoted fragment after
    // the first replacement. Iterate to a fixed point so callers can safely
    // redact an already-redacted command without changing it again. Avoid the
    // old unconditional second scan when the first pass was already a fixed
    // point (the common, unchanged-command case), while retaining the original
    // eight-pass bound for genuinely malformed input.
    // If nested work consumed most of the budget, retain the old second-pass
    // behavior so an already-unchanged but large input still observes the
    // work cap instead of bypassing it through this fast path.
    if (out === text && budget.remaining > MAX_REDACTION_WORK_CHARS / 2)
      return out;
    for (let pass = 0; pass < 8; pass++) {
      const next = redactDangerousCommandInner(out, 0, budget);
      if (next === out) return out;
      out = next;
    }
    return out;
  } finally {
    quoteContextCache.clear();
  }
}

function redactDangerousCommandInner(
  text,
  depth,
  budget = createRedactionBudget(),
) {
  if (depth === 0) quoteContextCache.clear();
  if (typeof text !== "string" || text === "") return "";
  if (depth > 0) {
    const charge = text.length * 4;
    if (budget.remaining < charge) return DANGEROUS_SECRET_REDACTION;
    budget.remaining -= charge;
  }
  const normalized = normalizeQuotedOptionWords(text);
  const nested = redactNestedShellCommands(normalized, depth, budget);
  let out = nested.text;
  // These forms are not covered by the generic key/value passes above.
  // Run them first so a long password cannot be partially transformed by
  // the generic token heuristic before its enclosing userinfo is masked.
  out = out.replace(
    QUOTED_URL_USERINFO,
    (
      match,
      quote,
      scheme,
      rawUsername,
      _rawPassword,
      delimiter,
      offset,
      source,
    ) => {
      if (isExplicitProseAt(source, offset + quote.length)) return match;
      const decoded = decodeShellWord(rawUsername);
      const username = quoteCurlUsername(
        decoded.value,
        rawUsername,
        decoded.sawQuote,
      );
      return `${quote}${scheme}${username}${delimiter === "@" ? "@" : ""}`;
    },
  );
  out = out.replace(
    URL_USERINFO,
    (match, scheme, rawUsername, _rawPassword, delimiter, offset, source) => {
      if (isExplicitProseAt(source, offset + scheme.length)) return match;
      const decoded = decodeShellWord(rawUsername);
      const username = quoteCurlUsername(
        decoded.value,
        rawUsername,
        decoded.sawQuote,
      );
      return `${scheme}${username}${delimiter === "@" ? "@" : ""}`;
    },
  );
  out = out.replace(
    ATTACHED_HEADER_VALUE,
    (match, lead, flag, rawValue, offset, source) => {
      if (isQuotedProseAt(source, offset + lead.length)) return match;
      const context = shellQuoteContextAt(source, offset + lead.length);
      const valueStart = offset + lead.length + flag.length;
      const matchEnd = offset + match.length;
      let value = rawValue;
      let suffix = "";
      if (
        context &&
        context.closeIndex >= valueStart &&
        context.closeIndex < matchEnd
      ) {
        value = rawValue.slice(0, context.closeIndex - valueStart);
        suffix = source.slice(context.closeIndex, matchEnd);
      }
      const redacted = redactAttachedHeaderValue(lead, flag, value);
      return redacted === null ? match : redacted + suffix;
    },
  );
  out = out.replace(
    NESTED_HEADER_VALUE,
    (match, lead, flag, rawValue, offset, source) => {
      const context = shellQuoteContextAt(source, offset + lead.length);
      if (!context?.nested) return match;
      const valueStart = offset + lead.length + flag.length;
      const matchEnd = offset + match.length;
      let value = rawValue;
      let suffix = "";
      if (context.closeIndex >= valueStart && context.closeIndex < matchEnd) {
        value = rawValue.slice(0, context.closeIndex - valueStart);
        suffix = source.slice(context.closeIndex, matchEnd);
      }
      const decoded = decodeShellWord(value);
      const colon = decoded.value.indexOf(":");
      if (colon < 0) return match;
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
      return `${lead}${flag}${quote}${decoded.value.slice(0, colon)}: ${DANGEROUS_SECRET_REDACTION}${quote}${suffix}`;
    },
  );
  // Handle dashed options as shell words before the older, deliberately
  // narrow assignment/header passes. This covers attached quotes, escaped
  // spaces, concatenated quote fragments, and unterminated quoted values.
  out = out.replace(
    SECRET_FLAG_VALUE,
    (match, lead, head, _value, offset, source) => {
      const context = shellQuoteContextAt(source, offset + lead.length);
      if (context && !context.nested) return match;
      // A nested sh -c string can make the word regex consume the outer
      // quote as another (unterminated) fragment. Put that enclosing close
      // quote (and anything after it) back; it is not part of the credential.
      const valueStart = offset + lead.length + head.length;
      const matchEnd = offset + match.length;
      const suffix =
        context &&
        context.closeIndex >= valueStart &&
        context.closeIndex < matchEnd
          ? source.slice(context.closeIndex, matchEnd)
          : "";
      return `${lead}${head}${DANGEROUS_SECRET_REDACTION}${suffix}`;
    },
  );
  if (/\bcurl\b/i.test(out)) {
    out = out.replace(
      CURL_SEGMENT,
      (match, lead, prefix, segment, offset, source) => {
        // A separator inside a quoted prose string is not a command boundary.
        // Nested sh -c/eval strings remain commands and are still scanned.
        if (isQuotedProseAt(source, offset + lead.length + prefix.length))
          return match;
        return (
          lead + prefix + segment.replace(CURL_USER_VALUE, redactCurlUserValue)
        );
      },
    );
  }
  if (SECRET_KEYWORD_TEST.test(out)) {
    // The final pattern is the generic long-token heuristic, which has a
    // different trigger and is handled below.
    for (let i = 0; i < SECRET_PATTERNS.length - 1; i++) {
      const { re, rep } = SECRET_PATTERNS[i];
      out = out.replace(re, rep);
    }
  }
  if (LONG_TOKEN_TEST.test(out)) {
    const { re, rep } = SECRET_PATTERNS[SECRET_PATTERNS.length - 1];
    out = out.replace(re, rep);
  }
  return nested.restore(out);
}

/** Per-record ring of remembered calls (the web UI detail list). */
export const DANGEROUS_RECENT_MAX = 20;

/**
 * Hard durable cap on the number of per-session records. The existing
 * upsert order appends newest records at the end; overflow drops the
 * oldest records and is counted in the document metadata. The preview/probe
 * path uses bounded subsets so a hostile oversized file cannot fan out an
 * unbounded number of PID child processes.
 */
export const DANGEROUS_CALL_MAX_RECORDS = 256;
/** Plural compatibility alias for embedders that name the state file. */
export const DANGEROUS_CALLS_MAX_RECORDS = DANGEROUS_CALL_MAX_RECORDS;

/**
 * The decision vocabulary written by the permission gate. The module
 * itself stores ANY short string (it never interprets the label — export
 * this for the gate, footer rendering and tests so all three agree).
 */
export const DANGEROUS_DECISIONS = ["approved", "auto-allowed", "denied"];

/**
 * One per-session dangerous-call record.
 * @typedef {object} DangerousCallRecord
 * @property {string} sessionId the owning pi session id (the key; the
 *   fallback key for an in-memory session without an id is `pid:<pid>`).
 * @property {number} pid owner process (the pi process that made the
 *   call). Owner liveness (dead, or recycled — current holder started
 *   after lastSeen) decides reaping; a live owner's record is the live
 *   session's tally.
 * @property {number} count total dangerous-scope invocations flagged.
 * @property {string} lastCommand the most recent command, REDACTED per
 *   redactDangerousCommand and truncated to DANGEROUS_COMMAND_MAX_CHARS.
 * @property {string} lastDecision the most recent outcome label
 *   (DANGEROUS_DECISIONS).
 * @property {string} firstSeen ISO timestamp of the first flagged call.
 * @property {string} lastSeen ISO timestamp of the most recent call (the
 *   activity clock: TTL + dead-grace both key on it).
 * @property {Array<{command: string, decision: string, at: string}>} recent
 *   the last DANGEROUS_RECENT_MAX calls, oldest first (commands redacted the
 *   same way as lastCommand).
 */

/**
 * Path of the shared dangerous-call state file:
 * `$PI_CODING_AGENT_DIR/little-coder-dangerous-calls.json` or
 * `~/.pi/agent/little-coder-dangerous-calls.json`.
 * @returns {string}
 */
export function dangerousCallsStatePath() {
  return join(getAgentDir(), DANGEROUS_CALLS_STATE_FILE);
}

/** Validate one recent[] item. */
function isRecentItem(r) {
  return (
    r &&
    typeof r === "object" &&
    typeof r.command === "string" &&
    typeof r.decision === "string" &&
    typeof r.at === "string"
  );
}

/** Validate one record object (reaping + callers). */
function isRecord(r) {
  return (
    r &&
    typeof r === "object" &&
    typeof r.sessionId === "string" &&
    r.sessionId.length > 0 &&
    typeof r.pid === "number" &&
    Number.isInteger(r.pid) &&
    r.pid > 0 &&
    typeof r.count === "number" &&
    Number.isFinite(r.count) &&
    r.count >= 0 &&
    typeof r.lastCommand === "string" &&
    typeof r.lastDecision === "string" &&
    typeof r.firstSeen === "string" &&
    typeof r.lastSeen === "string" &&
    Array.isArray(r.recent) &&
    r.recent.every(isRecentItem)
  );
}

/**
 * Lock-free snapshot read of the raw document (the rename-based atomic
 * write in updateSettingsFile guarantees a consistent read). Malformed /
 * missing file → {}. Never throws.
 * @returns {Record<string, any>}
 */
function readDocument() {
  try {
    const doc = JSON.parse(readFileSync(dangerousCallsStatePath(), "utf-8"));
    return doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

/** Resolve a document's optional lower cap, clamped to the hard maximum. */
function dangerousCallRecordCap(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return DANGEROUS_CALL_MAX_RECORDS;
  }
  return Math.min(DANGEROUS_CALL_MAX_RECORDS, Math.max(1, Math.floor(value)));
}

/**
 * Identity used to apply a pre-lock verdict only to the same record version.
 * lastSeen changes on every mark; count also distinguishes same-millisecond
 * concurrent writers. A changed record therefore retains its fresh state
 * instead of receiving a stale recycled-pid verdict.
 */
function dangerousCallRecordKey(r) {
  return JSON.stringify([r.sessionId, r.pid, r.firstSeen, r.lastSeen, r.count]);
}

/** Filter malformed rows and retain the newest suffix within the cap. */
function capDangerousCallRecords(records, maxRecords) {
  const valid = Array.isArray(records) ? records.filter(isRecord) : [];
  const cap = dangerousCallRecordCap(maxRecords);
  const dropped = Math.max(0, valid.length - cap);
  return { records: valid.slice(dropped), dropped };
}

function emptyDangerousCallOverflow() {
  return { droppedRecords: 0 };
}

function readDangerousCallOverflow(value) {
  const out = emptyDangerousCallOverflow();
  if (!value || typeof value !== "object") return out;
  // droppedEntries is accepted as a compatibility spelling for early
  // embedders; new writes use the record-specific name.
  const n = value.droppedRecords ?? value.droppedEntries;
  if (typeof n === "number" && Number.isFinite(n) && n > 0) {
    out.droppedRecords = Math.floor(n);
  }
  return out;
}

/**
 * Persist the durable record cap and cumulative overflow metadata. The
 * caller has already reaped TTL/gone-owner rows; only cap evictions count
 * as overflow. alreadyDropped covers rows evicted by the locked reaper's
 * own cap pass before the new upsert.
 */
function normalizeDangerousCallDocument(
  doc,
  records,
  maxRecords,
  alreadyDropped = 0,
) {
  const source = doc && typeof doc === "object" ? doc : {};
  const previous = readDangerousCallOverflow(source.overflowDetails);
  if (source.overflow === true && previous.droppedRecords === 0) {
    // Preserve an explicitly marked legacy overflow even if its detailed
    // counter was lost in a hand-edited/corrupt document.
    previous.droppedRecords = 1;
  }
  const capped = capDangerousCallRecords(records, maxRecords);
  const current = {
    droppedRecords:
      (Number.isFinite(alreadyDropped) && alreadyDropped > 0
        ? Math.floor(alreadyDropped)
        : 0) + capped.dropped,
  };
  const total = {
    droppedRecords: previous.droppedRecords + current.droppedRecords,
  };
  doc.records = capped.records;
  doc.maxRecords = dangerousCallRecordCap(maxRecords);
  doc.overflow = total.droppedRecords > 0 || source.overflow === true;
  doc.overflowDetails = doc.overflow ? { ...total } : null;
  return { currentOverflow: current, totalOverflow: total };
}

/**
 * Whether this record's owner is demonstrably GONE: the pid is dead, or
 * the pid was recycled — the process now holding it demonstrably started
 * after the record's lastSeen (best effort; probe failures degrade to
 * plain liveness, see pidStartedAfter in concurrency.mjs).
 *
 * Exported so the fleet view and any future consumer apply the SAME
 * owner-gone rule as the reaper — one implementation, no drift.
 * @param {DangerousCallRecord} r
 * @returns {boolean}
 */
export function isDangerousCallOwnerGone(r) {
  return !pidAlive(r.pid) || pidStartedAfter(r.pid, Date.parse(r.lastSeen));
}

/**
 * Non-blocking twin of isDangerousCallOwnerGone: same dead-OR-recycled
 * rule with the non-blocking probe (child_process.spawn, shared memo +
 * in-flight dedup, see concurrency.mjs) — for the 1 Hz fleet path and
 * public async owner checks. Never rejects. A dead pid resolves true
 * WITHOUT any probe (liveness is synchronous and authoritative).
 * @param {DangerousCallRecord} r
 * @returns {Promise<boolean>}
 */
export async function isDangerousCallOwnerGoneAsync(r) {
  if (!pidAlive(r.pid)) return true;
  return pidStartedAfterAsync(r.pid, Date.parse(r.lastSeen));
}

/** Shared TTL check (sync and async reapers apply the SAME rule). */
function pastTtl(r, now) {
  const at = Date.parse(r.lastSeen);
  return Number.isFinite(at) && now - at > DANGEROUS_CALL_TTL_MS;
}

/** Shared gone-owner grace check (same rule, both variants). */
function goneExpired(r, now) {
  const at = Date.parse(r.lastSeen);
  return Number.isFinite(at) && now - at > DANGEROUS_DEAD_GRACE_MS;
}

/**
 * Select a bounded set of records for recycled-pid probes. Normally the
 * durable cap already keeps this to one cap-sized pass. For a hostile
 * oversized document, probe the newest live records (the only ones that
 * can survive a cap after reaping) plus a bounded set of TTL-expired rows;
 * the latter keeps the reaper's probe behavior useful without allowing a
 * giant file to create a giant child-process fan-out.
 */
function dangerousCallProbeRecords(records, now) {
  const valid = Array.isArray(records) ? records.filter(isRecord) : [];
  if (valid.length <= DANGEROUS_CALL_MAX_RECORDS) return valid;
  const live = [];
  const expired = [];
  for (const r of valid) (pastTtl(r, now) ? expired : live).push(r);
  const selected = new Map();
  for (const r of [
    ...live.slice(-DANGEROUS_CALL_MAX_RECORDS),
    ...expired.slice(-DANGEROUS_CALL_MAX_RECORDS),
  ]) {
    selected.set(dangerousCallRecordKey(r), r);
  }
  return [...selected.values()];
}

/** Compute owner-gone verdicts with one bounded synchronous batch pass. */
function dangerousCallVerdictsSync(records, now = Date.now()) {
  const selected = dangerousCallProbeRecords(records, now);
  const alive = selected.map((r) => pidAlive(r.pid));
  let recycled = [];
  if (selected.length > 0) {
    try {
      recycled = pidStartedAfterBatch(
        selected.map((r) => ({ pid: r.pid, sinceMs: Date.parse(r.lastSeen) })),
      );
    } catch {
      // Unknown recycled-pid verdicts are retained fail-safe.
    }
  }
  if (!Array.isArray(recycled)) recycled = [];
  const verdicts = new Map();
  for (let index = 0; index < selected.length; index++) {
    verdicts.set(
      dangerousCallRecordKey(selected[index]),
      !alive[index] || recycled[index] === true,
    );
  }
  return verdicts;
}

/** Async twin; all child probes finish before a caller takes the lock. */
async function dangerousCallVerdictsAsync(records, now = Date.now()) {
  const selected = dangerousCallProbeRecords(records, now);
  const alive = selected.map((r) => pidAlive(r.pid));
  let recycled = [];
  if (selected.length > 0) {
    try {
      recycled = await pidStartedAfterBatchAsync(
        selected.map((r) => ({ pid: r.pid, sinceMs: Date.parse(r.lastSeen) })),
      );
    } catch {
      // Unknown recycled-pid verdicts are retained fail-safe.
    }
  }
  if (!Array.isArray(recycled)) recycled = [];
  const verdicts = new Map();
  for (let index = 0; index < selected.length; index++) {
    verdicts.set(
      dangerousCallRecordKey(selected[index]),
      !alive[index] || recycled[index] === true,
    );
  }
  return verdicts;
}

/**
 * Apply precomputed verdicts to a FRESH locked document. Only an identity
 * match may consume a verdict; newly arrived or changed records are
 * retained using cheap liveness/TTL checks. No child process is spawned in
 * this function, so the settings lock is never held for probe fan-out.
 */
function reapDangerousCallsWithVerdicts(
  records,
  verdicts,
  now = Date.now(),
  maxRecords = DANGEROUS_CALL_MAX_RECORDS,
) {
  const kept = [];
  if (!Array.isArray(records)) return { kept, droppedByCap: 0 };
  for (const r of records) {
    if (!isRecord(r)) continue;
    if (pastTtl(r, now)) continue;
    // Recheck cheap liveness under the lock even when the preprobe said
    // alive. A verdict from the preview is used only for the same version.
    const gone =
      !pidAlive(r.pid) || verdicts.get(dangerousCallRecordKey(r)) === true;
    if (gone && goneExpired(r, now)) continue;
    kept.push(r);
  }
  // Reaping happens before cap eviction, so stale rows do not displace
  // live records merely because they were oldest in the input document.
  const capped = capDangerousCallRecords(kept, maxRecords);
  return { kept: capped.records, droppedByCap: capped.dropped };
}

/**
 * Reap in ONE pass: drop malformed records, drop past-TTL records
 * (regardless of owner verdict — the bounded backstop), drop gone-owner
 * records past the dead grace, and enforce the durable newest-record cap.
 * Never throws.
 * @param {unknown} records
 * @param {number} [now]
 * @returns {Array<DangerousCallRecord>}
 */
export function reapDangerousCalls(records, now = Date.now()) {
  const verdicts = dangerousCallVerdictsSync(records, now);
  return reapDangerousCallsWithVerdicts(
    records,
    verdicts,
    now,
    DANGEROUS_CALL_MAX_RECORDS,
  ).kept;
}

/**
 * Non-blocking twin of reapDangerousCalls (same kept-set semantics, async
 * bounded batch probes — the 1 Hz fleet path). Never rejects.
 * @param {unknown} records
 * @param {number} [now]
 * @returns {Promise<Array<DangerousCallRecord>>}
 */
export async function reapDangerousCallsAsync(records, now = Date.now()) {
  const verdicts = await dangerousCallVerdictsAsync(records, now);
  return reapDangerousCallsWithVerdicts(
    records,
    verdicts,
    now,
    DANGEROUS_CALL_MAX_RECORDS,
  ).kept;
}

/**
 * Return synthetic closers for constructs cut off by the display cap. The
 * redactor already handles unterminated quotes, but a nested substitution needs
 * a closing delimiter before its inner command can be scanned. Any real
 * lookahead is bounded separately; these closers let the visible fragment be
 * classified without scanning the unbounded remainder of the command.
 * @param {string} text
 * @returns {string}
 */
function displayClosureSuffix(text) {
  let dollarClosers = 0;
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (
      text[i] === "$" &&
      text[i + 1] === "(" &&
      shellQuoteContextAt(text, i)?.quote !== "'" &&
      commandSubstitutionEnd(text, i + 1) < 0
    )
      dollarClosers++;
  }
  let backtickOpen = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "`" && shellQuoteContextAt(text, i)?.quote !== "'")
      backtickOpen = !backtickOpen;
  }
  return ")".repeat(dollarClosers) + (backtickOpen ? "`" : "");
}

/**
 * Redact only a bounded display window. The raw command is capped before the
 * expensive pass; 32 lookahead characters preserve the context of a token or
 * substitution cut by that cap. Synthetic closers handle constructs whose
 * delimiter lies beyond the lookahead, so the rest of the command is never
 * scanned. The final slice still bounds redaction expansion.
 * @param {string} rawCommand
 * @returns {string}
 */
function redactDangerousDisplayCommand(rawCommand) {
  const cap = DANGEROUS_COMMAND_MAX_CHARS;
  if (rawCommand.length <= cap)
    return redactDangerousCommand(rawCommand).slice(0, cap);
  let redactionInput = rawCommand.slice(0, cap + 32);
  redactionInput += displayClosureSuffix(redactionInput);
  return redactDangerousCommand(redactionInput).slice(0, cap);
}

/**
 * Flag one dangerous-scope bash invocation for THIS session. Fire-and-
 * forget at every call site: `void recordDangerousCall({...})` — the
 * command path never awaits it, so the locked write can never slow a
 * command execution. The stored text is REDACTED first (redactDangerousCommand
 * — what the record keeps is the SHAPE of the call, never a credential).
 *
 * Malformed machine state is repaired from its recoverable JSON prefix,
 * retaining live records where possible. Never rejects: lock/write failure
 * is swallowed (the flagging is an affordance, never a gate).
 * @param {{sessionId: string | null | undefined, command: string, decision: string}} what
 * @returns {Promise<{ok: boolean, overflow?: boolean, overflowDetails?: {droppedRecords: number}}>}
 */
export async function recordDangerousCall({ sessionId, command, decision }) {
  try {
    const key =
      typeof sessionId === "string" && sessionId
        ? sessionId
        : `pid:${process.pid}`;
    const iso = new Date().toISOString();
    // REDACT BEFORE STORING (the belt): the store is read by the footer AND
    // by the 1 Hz fleet snapshot, so a raw `curl -H "Authorization: bearer
    // sk-…"` would land in $PI_CODING_AGENT_DIR state and stream to the web
    // UI verbatim. The display cap is applied BEFORE the expensive redactor:
    // only the 240-character display prefix and 32 bounded lookahead chars
    // need to be scanned. Synthetic closers handle a substitution whose
    // delimiter is farther away. The redactor deliberately handles unterminated
    // quotes, URL userinfo and substitutions at that boundary, so truncation
    // cannot expose a raw credential fragment. A final slice bounds expansion.
    // Dangerous-scope classification has already happened in the permission
    // gate; it does not depend on the display-only redaction result.
    const rawCommand = typeof command === "string" ? command : "";
    const cmd = redactDangerousDisplayCommand(rawCommand);
    const dec = typeof decision === "string" ? decision.slice(0, 40) : "";
    const path = dangerousCallsStatePath();
    // Probe a lock-free preview first. The locked mutate below re-reads the
    // document and consumes verdicts only for identical record versions, so
    // a concurrent writer's newer mark is never overwritten by this preview.
    const preview = readDocument();
    const verdicts = await dangerousCallVerdictsAsync(preview.records);
    let currentOverflow = emptyDangerousCallOverflow();
    const res = await enqueueDangerousCallWrite(path, () =>
      updateSettingsFile(
        path,
        (doc) => {
          const maxRecords = dangerousCallRecordCap(doc.maxRecords);
          const reaped = reapDangerousCallsWithVerdicts(
            doc.records,
            verdicts,
            Date.now(),
            maxRecords,
          );
          const records = reaped.kept;
          const prev = records.find((r) => r.sessionId === key);
          const recent = [
            ...(prev?.recent ?? []),
            { command: cmd, decision: dec, at: iso },
          ].slice(-DANGEROUS_RECENT_MAX);
          const record = {
            sessionId: key,
            pid: process.pid,
            count: (prev?.count ?? 0) + 1,
            lastCommand: cmd,
            lastDecision: dec,
            firstSeen: prev?.firstSeen ?? iso,
            lastSeen: iso,
            recent,
          };
          const normalized = normalizeDangerousCallDocument(
            doc,
            [...records.filter((r) => r.sessionId !== key), record],
            maxRecords,
            reaped.droppedByCap,
          );
          currentOverflow = normalized.currentOverflow;
        },
        // Machine state heals malformed JSON while retaining recoverable live
        // dangerous-call records.
        { repair: true },
      ),
    );
    // res.ok false = the lock/write failed: nothing was recorded.
    if (!res.ok) return { ok: false };
    const result = { ok: true };
    if (currentOverflow.droppedRecords > 0) {
      result.overflow = true;
      result.overflowDetails = { ...currentOverflow };
    }
    return result;
  } catch {
    return { ok: false };
  }
}

/**
 * Lock-free snapshot read of all live records (reaping applied; recycled-pid
 * verdicts use the shared bounded batch probe). Malformed / missing file → []
 * until a machine-state writer repairs it. Never throws. The footer's refresh
 * reads its own session's record from
 * here.
 * @returns {Array<DangerousCallRecord>}
 */
export function listDangerousCalls() {
  const doc = readDocument();
  const verdicts = dangerousCallVerdictsSync(doc.records);
  return reapDangerousCallsWithVerdicts(
    doc.records,
    verdicts,
    Date.now(),
    dangerousCallRecordCap(doc.maxRecords),
  ).kept;
}

/**
 * Non-blocking twin of listDangerousCalls (same kept-set semantics, async
 * verdict) — the 1 Hz webui fleet path's source (consumed by
 * buildFleetSnapshot). Never rejects.
 * @returns {Promise<Array<DangerousCallRecord>>}
 */
export async function listDangerousCallsAsync() {
  const doc = readDocument();
  const verdicts = await dangerousCallVerdictsAsync(doc.records);
  return reapDangerousCallsWithVerdicts(
    doc.records,
    verdicts,
    Date.now(),
    dangerousCallRecordCap(doc.maxRecords),
  ).kept;
}

/**
 * This session's record (exact sessionId match), or null. Lock-free,
 * never throws — a read-only convenience over listDangerousCalls.
 * @param {string | null | undefined} sessionId
 * @returns {DangerousCallRecord | null}
 */
export function readDangerousCall(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  return listDangerousCalls().find((r) => r.sessionId === sessionId) ?? null;
}
