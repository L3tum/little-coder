import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { readFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_REDIRECT_HOPS,
  hostIsIpLiteral,
  isRestrictedFetchAddress,
  resolvedRestrictedIp,
} from "../_shared/url-guard.ts";
import {
  DEFAULT_MAX_SCAN,
  globFiles,
  normalizeGlobBase,
  normalizeMaxMatches,
  openContainedMatchWithinBase,
  renderGlobOutcome,
} from "./glob.ts";
import { normalizeMaxCharacters, normalizeMaxFiles } from "./limits.ts";

// Ports of tools.py::_glob, _webfetch, _websearch. Pi ships its own grep/find,
// so those are not re-registered here.

const BROWSER_TOOL_NAMES = [
  "BrowserNavigate",
  "BrowserClick",
  "BrowserType",
  "BrowserScroll",
  "BrowserExtract",
  "BrowserBack",
  "BrowserHistory",
];

function browserToolDescriptions(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, "..", "..", "..", "skills", "tools");
  const out: string[] = [];
  const mapping: Record<string, string> = {
    BrowserNavigate: "browser_navigate.md",
    BrowserClick: "browser_click.md",
    BrowserType: "browser_type.md",
    BrowserExtract: "browser_extract.md",
  };
  for (const name of BROWSER_TOOL_NAMES) {
    const file = mapping[name];
    if (!file) {
      out.push(`  ${name} — available on demand; see /enable-browser-tools`);
      continue;
    }
    try {
      const text = readFileSync(join(dir, file), "utf-8");
      const body = text.split("---").slice(2).join("---").trim();
      const first =
        body.split("\n").find((line) => line.trim().length > 0) ??
        "available on demand";
      out.push(`  ${name} — ${first.replace(/^##\s+/, "").slice(0, 90)}`);
    } catch {
      out.push(`  ${name} — available on demand; see /enable-browser-tools`);
    }
  }
  return out;
}

// Read at most ~charLimit UTF-16 code units from an already validated file
// handle WITHOUT loading the whole file into memory. Four bytes per code unit
// is a conservative UTF-8 ceiling; the extra byte lets a short file prove
// whether more text exists. The caller closes the handle after this returns.
async function readBounded(
  fh: FileHandle,
  charLimit: number,
): Promise<{ text: string; truncated: boolean }> {
  const limit = normalizeMaxCharacters(charLimit);
  if (limit <= 0) {
    return { text: (await fh.readFile()).toString("utf-8"), truncated: false };
  }
  const byteCap = limit * 4;
  const buf = Buffer.alloc(byteCap + 1);
  let bytesRead = 0;
  while (bytesRead < buf.length) {
    const result = await fh.read(
      buf,
      bytesRead,
      buf.length - bytesRead,
      bytesRead,
    );
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }

  // A full conservative buffer always contains more than `limit` code
  // units. At EOF, decode the final incomplete/invalid sequence instead.
  // Streaming decode avoids manufacturing U+FFFD for a sequence split by
  // the read boundary; any such sequence is beyond the returned window.
  const bufferFull = bytesRead === buf.length;
  const decoder = new TextDecoder("utf-8");
  let text = decoder.decode(buf.subarray(0, bytesRead), {
    stream: bufferFull,
  });
  if (!bufferFull) text += decoder.decode();

  const truncated = bufferFull || text.length > limit;
  if (truncated) {
    let end = Math.min(limit, text.length);
    // maxCharacters is a UTF-16 code-unit bound. Back off one unit rather
    // than returning a lone surrogate when the bound splits a pair.
    if (end > 0 && end < text.length) {
      const previous = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (
        previous >= 0xd800 &&
        previous <= 0xdbff &&
        next >= 0xdc00 &&
        next <= 0xdfff
      ) {
        end--;
      }
    }
    text = text.slice(0, end);
  }
  return { text, truncated };
}

function renderToolsListing(pi: ExtensionAPI): string {
  const allTools = pi.getAllTools() as Array<{
    name: string;
    description?: string;
  }>;
  const lines: string[] = ["Loaded Tools:", ""];
  const sorted = [...allTools].sort((a, b) => a.name.localeCompare(b.name));
  const loadedNames = new Set(sorted.map((t) => t.name));
  for (const tool of sorted) {
    const desc = (tool.description ?? "").split("\n")[0].slice(0, 80);
    lines.push(`  ${tool.name} — ${desc}`);
  }
  const hiddenBrowser = BROWSER_TOOL_NAMES.filter(
    (name) => !loadedNames.has(name),
  );
  if (hiddenBrowser.length > 0) {
    lines.push("");
    lines.push("Browser tools available on demand:");
    lines.push(...browserToolDescriptions());
    lines.push(
      "  Use enableBrowserTools (tool) or /enable-browser-tools (command) to load them.",
    );
  }
  lines.push("");
  lines.push(`Total: ${sorted.length} tools`);
  return lines.join("\n");
}

// Default vendor directory names to exclude from glob / findRead results.
const DEFAULT_VENDOR_DIRS = ["node_modules", ".git", "vendor"];

// ── outbound-SSRF-guarded fetch pipeline (webfetch + websearch) ─────────
// Threat model: the fetch tools are reachable by prompt injection planted
// in repo files or in previously fetched page content, and one tool call
// can both READ a local endpoint and EXFILTRATE the read in a second
// fetch — so every destination, including every redirect hop, must clear
// the shared address guard before a socket is opened.

const FETCH_TIMEOUT_MS = 30_000;

// Raw-body byte budget before the stream is CANCELLED. Bytes, not chars:
// the cap must stop accumulation, not just hide it — an internal host
// streaming gigabytes has to hit a cancel, not a race. 128 KiB is ~5x the
// 25K-char result window (worst case 3 UTF-8 bytes per BMP char = ~75 KiB)
// and ~4x the old loop's ~32K-char raw stop, so the result cap still
// decides every legitimate page. Exported only so tests can pin the cap.
export const FETCH_READ_CAP_BYTES = 128 * 1024;

// DuckDuckGo result pages are tag-heavy but the result__title entries sit
// early in the document; 256 KiB bounds websearch's memory without
// clipping real result sets.
const SEARCH_READ_CAP_BYTES = 256 * 1024;

class GuardedFetchError extends Error {}

function errorTextOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type AbortableRestrictedIpResolver = (
  hostname: string,
  restricted: (host: string) => boolean,
  signal?: AbortSignal,
) => Promise<string>;

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

/** Stop waiting for DNS as soon as the fetch timeout aborts the operation. */
function raceWithAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Run one URL (an initial target or a redirect Location) through the full
 * outbound-SSRF checklist: parseability, scheme, IP-class check on the
 * PARSED hostname, then the DNS layer for domain hosts. Returns the parsed
 * URL — callers hand THAT to fetch(), so the host actually connected to is
 * the exact host the guard classified; there is no window for our parser
 * and undici's to disagree about the authority boundary.
 *
 * Why the old `u.startsWith("http://")` check was unsound (kept as the
 * regression this replaces):
 *   - a string prefix runs before ANY parser normalization: case variants
 *     (`HTTP://127.0.0.1`) skip the prefix while fetch still accepts the
 *     URL, and leading/trailing C0-control+space plus embedded TAB/CR/LF
 *     are stripped by the parser — `"\thttp://127.0.0.1"` is loopback
 *     only after the string check saw something else;
 *   - authority-confusion forms — `http://evil.com#/@127.0.0.1/` and
 *     `http://evil.com\@127.0.0.1/` (WHATWG: host is evil.com; legacy
 *     parsers: 127.0.0.1) versus `http://evil.com@127.0.0.1/` (WHATWG:
 *     host really IS 127.0.0.1) — hinge on where the authority ends, and
 *     only the parser settles that. Under the WHATWG parse userinfo,
 *     fragments, and backslashes can never change the host we check and
 *     connect to;
 *   - numeric host forms — decimal `http://2130706433`, hex
 *     `http://0x7f000001`, short `http://127.1`, octal `http://0177.0.0.1` —
 *     are invisible to any string check but canonicalize to a dotted quad
 *     inside the WHATWG parser. Verified on Node 22: decimal, hex, octal
 *     and short forms ALL normalize to `127.0.0.1`, so letting the parsed
 *     hostname drive the check IS the normalization; nothing to fork here.
 *
 * TOCTOU residual, stated honestly: this DNS step and undici's own
 * connection-time resolution are SEPARATE lookups, so a rebinding zone can
 * still answer public here and private there. The true close is a pinned-IP
 * connector (custom undici connector dialing the validated address with
 * Host/SNI carried separately); that is flagged as follow-up work, not
 * pretended away. This layer does stop static attacker DNS (nip.io/sslip.io
 * and hostile zones) and every literal form.
 */
async function assertFetchTargetAllowed(
  raw: string,
  signal: AbortSignal,
): Promise<URL> {
  throwIfAborted(signal);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new GuardedFetchError(
      `${JSON.stringify(raw.slice(0, 120))} is not a valid URL`,
    );
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new GuardedFetchError(
      `url scheme ${JSON.stringify(u.protocol)} is not allowed — only http:// and https:// fetches are supported`,
    );
  }
  const host = u.hostname;
  if (isRestrictedFetchAddress(host)) {
    throw new GuardedFetchError(
      `navigation to ${host} is blocked — local/private/non-public addresses (loopback, link-local, RFC1918, CGNAT) are off-limits for the fetch tools: a prompt-injected model must not be able to read local services such as the loopback dashboard or the cloud metadata endpoint.`,
    );
  }
  // Skip the DNS layer for IP literals: the parser already canonicalized
  // decimal/hex/octal/short forms into the dotted quad / IPv6 literal just
  // checked, and the OS resolver would only echo such a host back.
  if (hostIsIpLiteral(host)) return u;
  let restrictedIp: string;
  try {
    // Newer resolvers can cancel the lookup itself through the optional
    // signal. The shared two-argument resolver ignores that argument, so the
    // race is also required to keep the timeout effective with its API.
    const resolveRestrictedIp =
      resolvedRestrictedIp as AbortableRestrictedIpResolver;
    restrictedIp = await raceWithAbort(
      resolveRestrictedIp(host, isRestrictedFetchAddress, signal),
      signal,
    );
  } catch (e: unknown) {
    throw new GuardedFetchError(
      `navigation to ${host} is blocked — the hostname could not be resolved (${errorTextOf(e)}). The SSRF guard fails closed: an unresolvable name cannot be fetched anyway.`,
    );
  }
  if (restrictedIp) {
    throw new GuardedFetchError(
      `navigation to ${host} is blocked — it resolves to a local/private/non-public address (${restrictedIp}), which is off-limits for the fetch tools under the same policy as literal local addresses.`,
    );
  }
  return u;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch with the SSRF guard re-applied to EVERY hop: `redirect: "manual"`
 * plus an explicit loop, because a single upfront check is bypassable by
 * one 302 (`redirect: "follow"` lets the redirect target pick the final
 * socket). Locations are resolved against the current hop (relative
 * Locations are legal) and re-enter the FULL checklist, including the DNS
 * layer. Exceeding MAX_REDIRECT_HOPS is a hard error, never a silent
 * truncation. The 30s abort covers the whole chain INCLUDING body reads —
 * the old code cleared the timer as soon as the first response headers
 * arrived.
 */
async function fetchGuarded<T>(
  rawUrl: string,
  headers: Record<string, string>,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let next = rawUrl;
    for (let hop = 0; ; hop++) {
      if (hop > MAX_REDIRECT_HOPS) {
        throw new GuardedFetchError(
          `redirect limit (${MAX_REDIRECT_HOPS} hops) exceeded — refusing to follow further redirects`,
        );
      }
      const u = await assertFetchTargetAllowed(next, controller.signal);
      const res = await fetch(u, {
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      const location = REDIRECT_STATUSES.has(res.status)
        ? res.headers.get("location")
        : null;
      if (!location) {
        try {
          return await consume(res);
        } catch (e) {
          // In particular, webfetch rejects non-2xx responses here. Do not
          // leave their bodies and sockets open while propagating the error.
          await res.body?.cancel().catch(() => {});
          throw e;
        }
      }
      // Drain the redirect stub so the socket is released, then resolve the
      // Location against THIS hop and loop — the next iteration re-runs the
      // full guard on it.
      await res.body?.cancel().catch(() => {});
      try {
        next = new URL(location, u).href;
      } catch {
        throw new GuardedFetchError(
          `redirect Location ${JSON.stringify(location.slice(0, 120))} is not a valid URL`,
        );
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read at most `byteCap` raw bytes of the response body as UTF-8 text, then
 * CANCEL the stream. The old code truncated only after accumulating (and,
 * when `res.body` was null, buffered the ENTIRE body via `res.text()`), so
 * a host returning gigabytes turned the output cap into a memory DoS.
 * Accumulation stops at the byte budget and the stream is cancelled — the
 * excess is never turned into a JS string.
 */
async function readCappedText(res: Response, byteCap: number): Promise<string> {
  // A body-less response means ZERO bytes — res.text() was the unbounded
  // buffering path this replaces.
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder("utf-8");
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    text += dec.decode(value, { stream: true });
    if (bytes >= byteCap) {
      await reader.cancel();
      break;
    }
  }
  text += dec.decode();
  return text;
}

// Named (instead of inlined in the registerTool call below) so
// prepareArguments can name the exact parameter type its casts must
// satisfy (Static<typeof findReadParams>).
const findReadParams = Type.Object({
  pattern: Type.String({ description: "Glob pattern e.g. **/*.py" }),
  path: Type.Optional(
    Type.String({ description: "Base directory (default: cwd)" }),
  ),
  maxFiles: Type.Optional(
    Type.Number({ description: "Max files to read (default 10, max 50)" }),
  ),
  maxCharacters: Type.Optional(
    Type.Number({
      description: "Max characters per file (default 4000, 0 = unlimited)",
    }),
  ),
  ignoreDefaultExcludes: Type.Optional(
    Type.Boolean({
      description: `If true (default), skip common vendor directories (${DEFAULT_VENDOR_DIRS.join(", ")}). Set to false to include them.`,
    }),
  ),
});

export default function (pi: ExtensionAPI) {
  // ── /tools command ────────────────────────────────────────────────────
  pi.registerCommand("tools", {
    description: "List all loaded tools",
    handler: async (_args, ctx) => {
      const text = renderToolsListing(pi);
      if (ctx.hasUI) {
        ctx.ui.notify(text, "info");
      }
    },
  });

  pi.registerTool({
    // Verb-prefixed like list_subagents / list_skills — bare noun names
    // collide with the models' mental model of "the tool about X".
    name: "list_tools",
    label: "List Tools",
    description:
      "List the current tool registry, including Browser* tools that are discoverable on demand.",
    promptSnippet:
      "list_tools(): list currently loaded tools and on-demand Browser* tools.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: renderToolsListing(pi) }],
        details: {},
      };
    },
  });

  // ── glob ────────────────────────────────────────────────────────────────
  pi.registerTool({
    name: "glob",
    label: "Glob",
    description:
      "Find files matching a glob pattern. Returns a sorted list of matching paths (up to 500). " +
      "Common dependency/build/cache dirs (node_modules, .git, dist, …) are skipped, and the walk " +
      "is bounded — for a focused search, pass a `path` rather than globbing a whole home directory.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern e.g. **/*.py" }),
      path: Type.Optional(
        Type.String({ description: "Base directory (default: cwd)" }),
      ),
      maxMatches: Type.Optional(
        Type.Number({ description: "Max matches (default 500, 0 = none)" }),
      ),
      ignoreDefaultExcludes: Type.Optional(
        Type.Boolean({
          description: `If true (default), skip common vendor directories (${DEFAULT_VENDOR_DIRS.join(", ")}). Set to false to include them.`,
        }),
      ),
    }),
    async execute(
      _id,
      { pattern, path, maxMatches, ignoreDefaultExcludes },
      _signal,
      _onUpdate,
      ctx,
    ) {
      try {
        const cwd = resolve(ctx?.cwd || process.cwd());
        const base = normalizeGlobBase(path || ".", cwd);
        const matchCap = normalizeMaxMatches(maxMatches);
        const outcome = await globFiles(pattern, {
          base,
          cwd,
          maxMatches: matchCap,
          heavyDirs: ignoreDefaultExcludes === false ? new Set() : undefined,
        });
        return {
          content: [
            {
              type: "text",
              text: renderGlobOutcome(outcome, DEFAULT_MAX_SCAN, matchCap),
            },
          ],
          details: {},
        };
      } catch (e) {
        return {
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // ── webfetch ────────────────────────────────────────────────────────────
  pi.registerTool({
    name: "webfetch",
    label: "WebFetch",
    description:
      "Fetch a URL and return its text content (HTML stripped). Capped at 25K chars.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch" }),
      prompt: Type.Optional(
        Type.String({
          description: "Hint for what to extract (informational)",
        }),
      ),
    }),
    async execute(_id, { url }) {
      try {
        const { contentType, body } = await fetchGuarded(
          String(url ?? ""),
          { "User-Agent": "little-coder/0.1" },
          async (res) => {
            if (!res.ok) {
              throw new GuardedFetchError(
                `HTTP ${res.status} ${res.statusText}`,
              );
            }
            return {
              contentType: res.headers.get("content-type") || "",
              body: await readCappedText(res, FETCH_READ_CAP_BYTES),
            };
          },
        );
        let text = body;
        if (contentType.includes("html")) {
          text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");
          text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
          text = text.replace(/<[^>]+>/g, " ");
          text = text.replace(/\s+/g, " ").trim();
        }
        if (text.length > 25_000) text = text.slice(0, 25_000);
        return { content: [{ type: "text", text }], details: {} };
      } catch (e) {
        return {
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // ── findRead ───────────────────────────────────────────────────────────
  pi.registerTool({
    name: "findRead",
    label: "FindRead",
    description:
      "Find files matching a glob pattern and read their contents in one call. " +
      "Combines glob + read so you don't need two separate tool calls. " +
      "Returns each file's path followed by its content, separated by headers. " +
      "Use maxFiles to limit how many files are read (default 5). " +
      "Use maxCharacters to limit characters per file (default 4000, 0 = unlimited). " +
      "WARNING: this tool can easily overload the context window — always use the lowest maxFiles/maxCharacters that gets the job done.",
    promptSnippet:
      "findRead(pattern, path?, maxFiles?, maxCharacters?, ignoreDefaultExcludes?): glob + read in one call.",
    parameters: findReadParams,
    prepareArguments(args) {
      if (!args || typeof args !== "object")
        return args as Static<typeof findReadParams>;
      const input = args as Record<string, unknown>;
      const rawMaxFiles =
        typeof input.maxFiles === "number" ? input.maxFiles : input.max_files;
      const rawMaxCharacters =
        typeof input.maxCharacters === "number"
          ? input.maxCharacters
          : input.max_characters;
      return {
        pattern: input.pattern,
        path: typeof input.path === "string" ? input.path : input.file_path,
        maxFiles:
          rawMaxFiles === undefined
            ? undefined
            : normalizeMaxFiles(rawMaxFiles),
        maxCharacters:
          rawMaxCharacters === undefined
            ? undefined
            : normalizeMaxCharacters(rawMaxCharacters),
        ignoreDefaultExcludes:
          typeof input.ignoreDefaultExcludes === "boolean"
            ? input.ignoreDefaultExcludes
            : typeof input.ignore_default_excludes === "boolean"
              ? input.ignore_default_excludes
              : undefined,
      } as Static<typeof findReadParams>;
    },
    async execute(
      _id,
      { pattern, path, maxFiles, maxCharacters, ignoreDefaultExcludes },
      _signal,
      _onUpdate,
      ctx,
    ): Promise<AgentToolResult<unknown> & { isError?: boolean }> {
      const cwd = resolve(ctx?.cwd || process.cwd());
      const base = normalizeGlobBase(path || ".", cwd);
      const limit = normalizeMaxFiles(maxFiles);
      const charLimit = normalizeMaxCharacters(maxCharacters);
      const invocation = [
        "findRead invocation:",
        `pattern=${JSON.stringify(pattern)}`,
        `path=${JSON.stringify(base)}`,
        `maxFiles=${limit}`,
        `maxCharacters=${charLimit}`,
        `ignoreDefaultExcludes=${ignoreDefaultExcludes !== false}`,
        "",
      ].join("\n");
      try {
        const outcome = await globFiles(pattern, {
          base,
          cwd,
          maxMatches: limit,
          heavyDirs: ignoreDefaultExcludes === false ? new Set() : undefined,
        });
        const matches = outcome.matches;

        if (matches.length === 0) {
          return {
            content: [
              {
                type: "text",
                text:
                  invocation +
                  renderGlobOutcome(outcome, DEFAULT_MAX_SCAN, limit),
              },
            ],
            details: { filesRead: 0, totalMatched: 0 },
          };
        }

        const capped = matches.slice(0, limit);
        const truncated: string[] = [];
        const parts: string[] = [];

        // Read files with bounded concurrency to avoid blocking the event loop.
        // Each batch processes up to CONCURRENCY files in parallel.
        const CONCURRENCY = 5;
        for (let i = 0; i < capped.length; i += CONCURRENCY) {
          const batch = capped.slice(i, i + CONCURRENCY);
          const batchResults = await Promise.all(
            batch.map(async (abs) => {
              const rel = abs.startsWith(base + "/")
                ? abs.slice(base.length + 1)
                : abs;
              try {
                const opened = await openContainedMatchWithinBase(
                  abs,
                  base,
                  cwd,
                  outcome.base,
                );
                try {
                  // Read and bound through the exact handle whose inode and
                  // procfs location were validated; never reopen by pathname.
                  const { text, truncated: wasTruncated } = await readBounded(
                    opened.handle,
                    charLimit,
                  );
                  if (wasTruncated) truncated.push(rel);
                  return `--- ${abs} ---\n${text}`;
                } finally {
                  await opened.handle.close();
                }
              } catch (e) {
                if ((e as { code?: unknown }).code === "ENOENT") {
                  return `--- ${abs} ---\n[File not found]`;
                }
                return `--- ${abs} ---\n[Error reading: ${(e as Error).message}]`;
              }
            }),
          );
          parts.push(...batchResults);
        }

        const suffix: string[] = [];
        if (outcome.matchTruncated) {
          suffix.push(
            `\n[Showing first ${limit} matched files. Increase maxFiles or narrow the pattern to see more.]`,
          );
        }
        if (outcome.scanTruncated) {
          suffix.push(
            `[Search stopped after scanning many entries; results may be incomplete. Narrow the base path.]`,
          );
        }
        if (truncated.length > 0) {
          suffix.push(
            `[Truncated to ${charLimit} characters: ${truncated.join(", ")}]`,
          );
        }

        return {
          content: [
            {
              type: "text",
              text: invocation + parts.join("\n\n") + suffix.join("\n"),
            },
          ],
          details: { filesRead: capped.length, totalMatched: matches.length },
        };
      } catch (e) {
        return {
          content: [
            {
              type: "text",
              text: invocation + `Error: ${(e as Error).message}`,
            },
          ],
          details: { verified: false, applied: 0, skipped: 0, lines: 0 },
          isError: true,
        };
      }
    },
  });

  // ── websearch ───────────────────────────────────────────────────────────
  pi.registerTool({
    name: "websearch",
    label: "WebSearch",
    description:
      "Search the web via DuckDuckGo and return the top ~8 results as Markdown.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
    }),
    async execute(_id, { query }) {
      try {
        // Same guarded pipeline as webfetch: the DDG host is a constant, but
        // `redirect: "follow"` let ANY 302 from that exchange pick a new
        // destination socket, and `res.text()` buffered the reply without
        // bound. One guard, both tools — identical posture.
        const body = await fetchGuarded(
          `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
          { "User-Agent": "Mozilla/5.0 (compatible)" },
          (res) => readCappedText(res, SEARCH_READ_CAP_BYTES),
        );
        const titleRe =
          /class="result__title"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
        const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/div>/g;
        const titles: Array<{ link: string; title: string }> = [];
        let m: RegExpExecArray | null;
        while ((m = titleRe.exec(body)) && titles.length < 8) {
          titles.push({
            link: m[1],
            title: m[2].replace(/<[^>]+>/g, "").trim(),
          });
        }
        const snippets: string[] = [];
        while ((m = snippetRe.exec(body)) && snippets.length < 8) {
          snippets.push(m[1].replace(/<[^>]+>/g, "").trim());
        }
        if (titles.length === 0) {
          return {
            content: [{ type: "text", text: "No results found" }],
            details: {},
          };
        }
        const out = titles
          .map((t, i) => `**${t.title}**\n${t.link}\n${snippets[i] ?? ""}`)
          .join("\n\n");
        return { content: [{ type: "text", text: out }], details: {} };
      } catch (e) {
        return {
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
          details: {},
          isError: true,
        };
      }
    },
  });
}
