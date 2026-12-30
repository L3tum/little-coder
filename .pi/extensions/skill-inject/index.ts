import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getLittleCoderOptions } from "../_shared/little-coder-options.ts";
import { Type } from "@sinclair/typebox";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillFile, type ParsedSkill } from "./frontmatter.ts";
import {
  getAgentDir,
  readGlobalSettingsDoc,
} from "../_shared/little-coder-settings.mjs";
import { estimateTokens } from "../_shared/token-estimate.ts";
import { updateSettingsFile } from "../_shared/settings-write.mjs";

export interface SkillEntry {
  name: string;
  type: string;
  sourceDir: string;
  origin: "repo" | "user";
  path: string;
  body: string;
  /** Lazy full-body reader used for skills larger than the metadata prefix cap. */
  bodyLoader?: () => string;
  tokenCost: number;
  /** Cached estimates populated by the loader; optional for test fixtures. */
  bodyTokenCost?: number;
  prompt?: string;
  promptTokenCost?: number;
  targetTool?: string;
  description?: string;
  keywords: string[];
  requiresTools: string[];
}

const toolSkills = new Map<string, SkillEntry>();
const explicitSkills = new Map<string, SkillEntry>();
const allSkills: SkillEntry[] = [];
const selectionCache = new Map<string, { block: string; tokenCost: number }>();
const SELECTION_CACHE_MAX = 32;
const SELECTION_CACHE_MAX_BYTES = 8 * 1024 * 1024;
let selectionCacheBytes = 0;
let catalogSignature: string | null = null;
let catalogRevision = 0;
let commandApi: ExtensionAPI | null = null;
const registeredSkillCommands = new WeakMap<ExtensionAPI, Set<string>>();
const explicitSkillLoaders = new WeakMap<
  ExtensionAPI,
  (skill: SkillEntry, ctx: ExtensionContext) => void
>();
interface SkillMetadataCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  parsed: ParsedSkill | null;
  bodyTokenCost: number;
  large: boolean;
  hasBody: boolean;
}
const skillMetadataCache = new Map<string, SkillMetadataCacheEntry>();
const skillMetadataVersions = new Map<string, string>();
const SKILL_METADATA_CACHE_MAX = 512;
const SKILL_FILE_MAX_BYTES = 1024 * 1024;
const SKILL_FULL_FILE_MAX_BYTES = 16 * 1024 * 1024;
let skillMetadataCacheLimit = SKILL_METADATA_CACHE_MAX;
let loaded = false;
const CATALOG_SCAN_TTL_MS = 250;
let lastCatalogScanMs = 0;
const recentToolCalls: string[] = [];
let lastFailedTool: string | null = null;
let userTurn = 0;
let longConversationLastWarnTurn = -999;
const recentInjected = new Map<string, number>();
const COOLDOWN_TURNS = 3;

const RESEARCH_TRIGGERS = [
  /\bbrows(?:e|ing|er)\b/i,
  /\bonline\b/i,
  /\bresearch(?:ing)?\b/i,
  /\blook\s+up\b/i,
  /\blookup\b/i,
  /\bsearch\s+(?:the|for)\b/i,
  /\bweb\s*search\b/i,
  /\bwikipedia\b/i,
  /\bwebsite\b/i,
  /\bweb\s*page\b/i,
  /\bgoogle\b/i,
  /\bcite|citation\b/i,
  /\bfact[-\s]?check/i,
];
const REVIEW_TRIGGERS = [
  /\bcode\s+review\b/i,
  /\breview\s+mode\b/i,
  /\breview(?:ing)?\s+(?:this\s+|the\s+)?(?:code|diff|pr|pull\s+request|merge\s+request|change|changes|uncommitted\s+changes)\b/i,
  /\breview(?:ing)?\s+.*\bchanges\b/i,
  /\b(?:pr|pull\s+request|merge\s+request)\s+review\b/i,
  /\brequest\s+changes\b/i,
  /\bapprove\s+(?:this\s+)?(?:pr|pull\s+request|merge\s+request|change|changes)\b/i,
];
const RESEARCH_DIRECTIVE = [
  "",
  "## Research-first directive",
  "This task involves online research.",
  "1. If Browser* tools are not active yet, call enableBrowserTools first.",
  "2. Gather facts with BrowserNavigate / BrowserExtract (or websearch for first hops).",
  "3. Save each citable fact via EvidenceAdd before relying on it.",
  "4. Only then answer or make file edits.",
  "",
].join("\n");
const MIN_SCORE_THRESHOLD = 2.0;
const PER_ENTRY_CAP = 150;

function repoSkillsRoot(): string {
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "skills",
  );
}

function userSkillsRoot(): string {
  return (
    process.env.LITTLE_CODER_USER_SKILLS_DIR || join(homedir(), ".pi", "skills")
  );
}

function settingsPath(): string {
  // Same $PI_CODING_AGENT_DIR convention as the launcher, _shared, subagent
  // and permission-gate: getAgentDir() honors the env var (with `~`
  // expansion), falling back to ~/.pi/agent when unset.
  return join(getAgentDir(), "settings.json");
}

// The global settings doc as consumed here: an arbitrary JSON object
// carrying the `little_coder` namespace (guaranteed to be an object by
// littleCoderSettings()).
interface SettingsDoc {
  little_coder: Record<string, unknown>;
  [key: string]: unknown;
}
// Single shared freshness-cached reader (path-keyed mtime/size key, only
// successful reads cached — see _shared/little-coder-settings.mjs
// readGlobalSettingsDoc). It replaced this module's former local
// settingsDocCache (identical keying) so all extensions share ONE cache of
// the same file. The `{}` fallback on a missing/malformed file is kept at
// THIS boundary: the shared reader returns null, and `{}` is what the
// littleCoderSettings()/persistedBudget() callers have always seen.
function readSettings(): Record<string, unknown> {
  return readGlobalSettingsDoc() ?? {};
}
async function writeSettings(
  settings: SettingsDoc,
): Promise<{ ok: boolean; error?: string }> {
  // The shared locked writer (same proper-lockfile lock the launcher stamp
  // and permission-gate /allow take): the pre-migration version was an
  // UNLOCKED, NON-ATOMIC full-document write of the same settings.json.
  const res = await updateSettingsFile(settingsPath(), (doc) => {
    Object.assign(doc, settings);
  });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}
function littleCoderSettings(): SettingsDoc {
  const s = readSettings();
  s.little_coder ??= {};
  return s as SettingsDoc;
}
function persistedBudget(
  key: "knowledgeTokenBudget" | "skillTokenBudget",
): number | undefined {
  const lc = (readSettings()?.little_coder ?? {}) as Record<string, unknown>;
  const snakeKey =
    key === "knowledgeTokenBudget"
      ? "knowledge_token_budget"
      : "skill_token_budget";
  const value = lc[key] ?? lc[snakeKey];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}
async function setPersistedBudgets(
  knowledgeTokenBudget: number,
  skillTokenBudget: number,
): Promise<{ ok: boolean; error?: string }> {
  const s = littleCoderSettings();
  s.little_coder.knowledgeTokenBudget = knowledgeTokenBudget;
  s.little_coder.skillTokenBudget = skillTokenBudget;
  return writeSettings(s);
}

function inferType(sourceDir: string, fmType: unknown): string {
  if (typeof fmType === "string" && fmType) return fmType;
  if (sourceDir === "tools") return "tool";
  if (sourceDir === "knowledge") return "knowledge";
  if (sourceDir === "protocols") return "protocol";
  return sourceDir || "skill";
}

function walkMarkdown(dir: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(path, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(path);
    } else if (entry.isSymbolicLink()) {
      try {
        const info = statSync(path);
        if (info.isDirectory()) walkMarkdown(path, out);
        else if (info.isFile() && entry.name.endsWith(".md")) out.push(path);
      } catch {}
    }
  }
  return out;
}

function readSkillPrefix(path: string, maxBytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (count === 0) break;
      bytes += count;
    }
    return buffer.subarray(0, bytes).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function enforceSkillMetadataCacheLimit(): void {
  while (skillMetadataCache.size > skillMetadataCacheLimit) {
    const oldest = skillMetadataCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    skillMetadataCache.delete(oldest);
  }
}

function cacheSkillMetadata(
  path: string,
  entry: SkillMetadataCacheEntry,
): void {
  skillMetadataCache.delete(path);
  skillMetadataCache.set(path, entry);
  enforceSkillMetadataCacheLimit();
}

function readSkillMetadata(path: string): SkillMetadataCacheEntry | null {
  try {
    const stat = statSync(path);
    const cached = skillMetadataCache.get(path);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size
    ) {
      // Refresh LRU recency without repeating file I/O or token estimation.
      skillMetadataCache.delete(path);
      skillMetadataCache.set(path, cached);
      enforceSkillMetadataCacheLimit();
      return cached;
    }

    const large = stat.size > SKILL_FILE_MAX_BYTES;
    let parsed: ParsedSkill | null = null;
    let hasBody = false;
    if (!large) {
      parsed = parseSkillFile(readFileSync(path, "utf-8"));
      hasBody = Boolean(parsed?.body?.length);
    } else {
      parsed = parseSkillFile(readSkillPrefix(path, SKILL_FILE_MAX_BYTES));
      hasBody = Boolean(parsed?.body?.length);
      if ((!parsed || !parsed.body) && stat.size <= SKILL_FULL_FILE_MAX_BYTES) {
        const full = parseSkillFile(readFileSync(path, "utf-8"));
        if (full) {
          parsed = full;
          hasBody = Boolean(full.body?.length);
        }
      }
      if (parsed) parsed = { ...parsed, body: "" };
    }
    const lazyBody = large;
    const entry: SkillMetadataCacheEntry = {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      parsed,
      // Large bodies are estimated from their bounded on-disk size and read
      // lazily only when the skill is actually injected.
      bodyTokenCost: parsed
        ? estimateTokens(lazyBody ? stat.size : parsed.body.length)
        : 0,
      large: lazyBody,
      hasBody,
    };
    cacheSkillMetadata(path, entry);
    return entry;
  } catch {
    return null;
  }
}

function getCachedSelectionBlock(
  key: string,
): { block: string; tokenCost: number } | undefined {
  const cached = selectionCache.get(key);
  if (cached) {
    // Refresh LRU recency without rebuilding the rendered block.
    selectionCache.delete(key);
    selectionCache.set(key, cached);
  }
  return cached;
}

function cacheSelectionBlock(
  key: string,
  value: { block: string; tokenCost: number },
): void {
  const previous = selectionCache.get(key);
  if (previous) {
    selectionCacheBytes -= Buffer.byteLength(previous.block);
    selectionCache.delete(key);
  }
  const bytes = Buffer.byteLength(value.block);
  if (bytes > SELECTION_CACHE_MAX_BYTES) return;
  selectionCache.set(key, value);
  selectionCacheBytes += bytes;
  while (
    selectionCache.size > SELECTION_CACHE_MAX ||
    selectionCacheBytes > SELECTION_CACHE_MAX_BYTES
  ) {
    const oldest = selectionCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const entry = selectionCache.get(oldest);
    if (entry) selectionCacheBytes -= Buffer.byteLength(entry.block);
    selectionCache.delete(oldest);
  }
}

function loadSkills(
  force = false,
  api: ExtensionAPI | null = commandApi,
): void {
  const now = Date.now();
  if (loaded && !force && now - lastCatalogScanMs < CATALOG_SCAN_TTL_MS) {
    if (api) registerSkillCommands(api);
    return;
  }
  lastCatalogScanMs = now;
  const roots = [
    { root: repoSkillsRoot(), origin: "repo" as const },
    { root: userSkillsRoot(), origin: "user" as const },
  ];
  const files: Array<{
    path: string;
    root: string;
    origin: "repo" | "user";
    metadata: SkillMetadataCacheEntry | null;
  }> = [];
  const signatures: string[] = [];

  // Discover the complete catalog before reading metadata so the LRU capacity
  // covers malformed and empty files as well as valid skills.
  for (const { root, origin } of roots) {
    for (const path of walkMarkdown(root)) {
      files.push({ path, root, origin, metadata: null });
    }
  }
  skillMetadataCacheLimit = Math.max(
    SKILL_METADATA_CACHE_MAX,
    files.length * 2 + 16,
  );
  enforceSkillMetadataCacheLimit();
  // readFileSync + parseSkillFile + token estimation happen only when
  // readSkillMetadata sees a new mtime/ctime/size key.
  for (const file of files) {
    const metadata = readSkillMetadata(file.path);
    file.metadata = metadata;
    signatures.push(
      `${file.origin}:${file.path}:${metadata?.mtimeMs ?? "missing"}:${metadata?.ctimeMs ?? "missing"}:${metadata?.size ?? "missing"}`,
    );
  }
  const activePaths = new Set(files.map((file) => file.path));
  for (const cachedPath of skillMetadataCache.keys()) {
    if (!activePaths.has(cachedPath)) skillMetadataCache.delete(cachedPath);
  }
  const nextSignature = signatures.join("\n");
  if (loaded && nextSignature === catalogSignature) {
    lastCatalogScanMs = Date.now();
    enforceSkillMetadataCacheLimit();
    if (api) registerSkillCommands(api);
    return;
  }

  catalogRevision++;
  selectionCache.clear();
  selectionCacheBytes = 0;
  const previousByPath = new Map(allSkills.map((skill) => [skill.path, skill]));
  const nextSkills: SkillEntry[] = [];
  for (const { path, root, origin, metadata } of files) {
    const parsed = metadata?.parsed;
    if (
      !metadata ||
      !parsed ||
      metadata.hasBody === false ||
      (!parsed.body && !metadata.large)
    ) {
      skillMetadataVersions.delete(path);
      continue;
    }
    const version = `${metadata.mtimeMs}:${metadata.ctimeMs}:${metadata.size}`;
    const previous = previousByPath.get(path);
    if (previous && skillMetadataVersions.get(path) === version) {
      nextSkills.push(previous);
      continue;
    }
    if (parsed.warnings.length)
      console.debug("[skill-inject] frontmatter:", path, parsed.warnings);
    const fm = parsed.frontmatter;
    const rel = relative(root, path).split(/[\\/]/);
    const sourceDir =
      origin === "user" ? "user" : rel[0] || basename(dirname(path));
    const type = inferType(sourceDir, fm.type);
    const targetTool =
      typeof fm.target_tool === "string" && fm.target_tool
        ? fm.target_tool
        : undefined;
    const name =
      (typeof fm.name === "string" && fm.name) ||
      (typeof fm.topic === "string" && fm.topic) ||
      targetTool ||
      basename(path, ".md");
    const description =
      typeof fm.description === "string" && fm.description
        ? fm.description
        : firstBodyLine(parsed.body);
    let tokenCost = typeof fm.token_cost === "number" ? fm.token_cost : 150;
    if (type !== "tool" && tokenCost > PER_ENTRY_CAP) tokenCost = PER_ENTRY_CAP;
    const keywords = Array.isArray(fm.keywords)
      ? (fm.keywords as string[]).map((k) => k.toLowerCase())
      : [];
    const requiresTools = Array.isArray(fm.requires_tools)
      ? (fm.requires_tools as string[])
      : [];
    const entry: SkillEntry = {
      name,
      type,
      sourceDir,
      origin,
      path,
      body: parsed.body,
      bodyLoader: metadata.large
        ? () => {
            if (statSync(path).size > SKILL_FULL_FILE_MAX_BYTES) return "";
            const full = parseSkillFile(readFileSync(path, "utf-8"));
            return full?.body ?? "";
          }
        : undefined,
      tokenCost,
      bodyTokenCost: metadata.bodyTokenCost,
      targetTool,
      description,
      keywords,
      requiresTools,
    };

    if (previous) {
      const promptChanged =
        previous.body !== entry.body ||
        previous.name !== entry.name ||
        previous.targetTool !== entry.targetTool ||
        previous.bodyLoader !== undefined ||
        entry.bodyLoader !== undefined;
      Object.assign(previous, entry);
      if (promptChanged) {
        previous.prompt = undefined;
        previous.promptTokenCost = undefined;
      }
      nextSkills.push(previous);
    } else {
      nextSkills.push(entry);
    }
    skillMetadataVersions.set(path, version);
  }
  for (const cachedPath of skillMetadataVersions.keys()) {
    if (!activePaths.has(cachedPath)) skillMetadataVersions.delete(cachedPath);
  }

  allSkills.length = 0;
  for (const skill of nextSkills) allSkills.push(skill);
  toolSkills.clear();
  explicitSkills.clear();
  for (const entry of allSkills) {
    const { origin, name, targetTool } = entry;
    for (const alias of skillNameAliases(name)) {
      explicitSkills.set(`${origin}:${alias}`, entry);
      if (origin === "user" || !explicitSkills.has(alias)) {
        explicitSkills.set(alias, entry);
      }
    }
    if (targetTool && (origin === "user" || !toolSkills.has(targetTool)))
      toolSkills.set(targetTool, entry);
  }
  skillMetadataCacheLimit = Math.max(
    SKILL_METADATA_CACHE_MAX,
    files.length * 2 + 16,
  );
  enforceSkillMetadataCacheLimit();
  catalogSignature = nextSignature;
  loaded = true;
  lastCatalogScanMs = Date.now();
  selectionCache.clear();
  if (api) registerSkillCommands(api);
}

function firstBodyLine(body: string): string | undefined {
  return body
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean)
    ?.slice(0, 140);
}

export function predictTools(
  userText: string,
  skills: SkillEntry[] = allSkills,
): string[] {
  const scored = skills
    .filter((s) => s.targetTool)
    .map((entry) => ({ entry, score: scoreEntry(userText, entry) }))
    .filter((x) => x.score >= 1)
    .sort((a, b) => b.score - a.score || (a.entry.origin === "user" ? -1 : 1));
  const predicted: string[] = [];
  for (const { entry } of scored) {
    if (entry.targetTool && !predicted.includes(entry.targetTool))
      predicted.push(entry.targetTool);
  }
  return predicted;
}

export function scoreEntry(userText: string, e: SkillEntry): number {
  if (e.keywords.length === 0) return 0;
  const textLower = userText.toLowerCase();
  const words = new Set(textLower.split(/\s+/).filter(Boolean));
  let score = 0;
  for (const kw of e.keywords)
    score += kw.includes(" ")
      ? textLower.includes(kw)
        ? 2
        : 0
      : words.has(kw)
        ? 1
        : 0;
  if (
    e.keywords.some((kw) => kw === "code review" || kw === "pr review") &&
    REVIEW_TRIGGERS.some((re) => re.test(userText))
  )
    score += 2;
  return score;
}

function selectToolSkills(
  prompt: string,
  budget: number,
  allowed?: Set<string>,
  required: string[] = [],
): {
  selected: SkillEntry[];
  skippedBudget: SkillEntry[];
  suppressedRecent: SkillEntry[];
} {
  const selected: SkillEntry[] = [];
  const skippedBudget: SkillEntry[] = [];
  const suppressedRecent: SkillEntry[] = [];
  let used = 0;
  const tryAdd = (name: string, force = false): void => {
    const sk = toolSkills.get(name);
    if (
      !sk ||
      selected.includes(sk) ||
      skippedBudget.includes(sk) ||
      suppressedRecent.includes(sk)
    )
      return;
    if (allowed && !allowed.has(name)) return;
    const recentKey = sk.targetTool ?? `${sk.origin}:${sk.path}:${sk.name}`;
    const recent = recentInjected.get(recentKey);
    if (!force && recent !== undefined && userTurn - recent < COOLDOWN_TURNS) {
      suppressedRecent.push(sk);
      return;
    }
    if (!force && used + sk.tokenCost > budget) {
      skippedBudget.push(sk);
      return;
    }
    selected.push(sk);
    used += sk.tokenCost;
  };
  for (const t of required) tryAdd(t, true);
  if (lastFailedTool) tryAdd(lastFailedTool, true);
  for (const name of recentToolCalls.slice(0, 4)) tryAdd(name);
  for (const name of predictTools(prompt)) tryAdd(name);
  return { selected, skippedBudget, suppressedRecent };
}

function selectReferenceSkills(
  prompt: string,
  budget: number,
): { selected: SkillEntry[]; skippedBudget: SkillEntry[] } {
  const scored = allSkills
    .filter((s) => !s.targetTool)
    .map((entry) => ({ entry, score: scoreEntry(prompt, entry) }))
    .filter((x) => x.score >= MIN_SCORE_THRESHOLD)
    .sort((a, b) => b.score - a.score);
  const selected: SkillEntry[] = [];
  const skippedBudget: SkillEntry[] = [];
  let used = 0;
  for (const { entry } of scored) {
    if (used + entry.tokenCost > budget) {
      skippedBudget.push(entry);
      continue;
    }
    selected.push(entry);
    used += entry.tokenCost;
  }
  return { selected, skippedBudget };
}

function looksLikeResearchTask(text: string): boolean {
  return !!text && RESEARCH_TRIGGERS.some((re) => re.test(text));
}

function looksLikeReviewTask(text: string): boolean {
  return !!text && REVIEW_TRIGGERS.some((re) => re.test(text));
}

function ensureSkillBody(skill: SkillEntry): (() => void) | null {
  const loader = skill.bodyLoader;
  if (!loader) return null;
  const previousBody = skill.body;
  const previousTokenCost = skill.bodyTokenCost;
  try {
    const body = loader();
    skill.body = body;
    const cached = skillMetadataCache.get(skill.path);
    skill.bodyTokenCost =
      cached?.parsed?.body === body
        ? cached.bodyTokenCost
        : estimateTokens(body.length);
  } catch {
    // Keep the bounded metadata placeholder if the full read fails.
  }
  skill.prompt = undefined;
  skill.promptTokenCost = undefined;
  return () => {
    skill.body = previousBody;
    skill.bodyTokenCost = previousTokenCost;
    skill.bodyLoader = loader;
    skill.prompt = undefined;
    skill.promptTokenCost = undefined;
  };
}

function buildBlock(tools: SkillEntry[], refs: SkillEntry[]): string {
  let out = "";
  if (tools.length > 0) {
    out += "\n\n## Tool Usage Guidance\n";
    for (const s of tools) {
      const release = ensureSkillBody(s);
      try {
        out += `\n### ${s.targetTool}\n${s.body}\n`;
      } finally {
        release?.();
      }
    }
  }
  if (refs.length > 0) {
    out += "\n\n## Skill Reference\n";
    for (const s of refs) {
      const release = ensureSkillBody(s);
      try {
        out += `\n### ${s.name}\n${s.body}\n`;
      } finally {
        release?.();
      }
    }
  }
  return out;
}

// Canonical chars→tokens estimate — the single shared implementation
// (_shared/token-estimate.ts, the same 3.5 chars/token ratio read-guard
// used to own). Replaces the former local copy, which was semantically
// identical (Math.ceil(text.length / 3.5) vs Math.ceil(chars / 3.5)).

function explicitSkillPrompt(skill: SkillEntry): string {
  const release = ensureSkillBody(skill);
  try {
    if (skill.prompt !== undefined && skill.promptTokenCost !== undefined) {
      return skill.prompt;
    }
    const title = skill.targetTool ?? skill.name;
    const prompt = [
      `The user explicitly loaded skill '${skill.name}' via /skill:${skill.name}.`,
      `Apply this skill guidance for the next response:`,
      ``,
      `## ${title}`,
      skill.body,
    ].join("\n");
    // Small skills retain their rendered prompt. Lazy large skills release
    // their body and prompt after the caller receives the rendered string.
    if (!skill.bodyLoader) {
      skill.prompt = prompt;
      skill.promptTokenCost = estimateTokens(prompt.length);
    }
    return prompt;
  } finally {
    release?.();
  }
}

/**
 * Normalize skill names so underscores and hyphens are treated equivalently.
 * A user typing /skill:code-review will match a skill named code_review.
 */
function normalizeSkillName(name: string): string {
  return name.toLowerCase().replace(/[_]+/g, "-");
}

function skillNameAliases(name: string): Set<string> {
  const lower = name.toLowerCase();
  const hyphenated = normalizeSkillName(lower);
  return new Set([name, lower, hyphenated, hyphenated.replace(/-+/g, "_")]);
}

function findExplicitSkill(
  name: string,
  api: ExtensionAPI | null = commandApi,
): SkillEntry | undefined {
  loadSkills(true, api);
  const key = name.trim();
  // Try exact match, lowercase, then normalized (underscore ↔ hyphen)
  return (
    explicitSkills.get(key) ??
    explicitSkills.get(key.toLowerCase()) ??
    explicitSkills.get(normalizeSkillName(key))
  );
}

function copyDir(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    const from = join(src, name);
    const to = join(dest, name);
    const st = statSync(from);
    if (st.isDirectory()) copyDir(from, to);
    else copyFileSync(from, to);
  }
}

function promotableUserSkills(
  api: ExtensionAPI | null = commandApi,
): SkillEntry[] {
  loadSkills(true, api);
  const repoNames = new Set(
    allSkills
      .filter((skill) => skill.origin === "repo")
      .map((skill) => skill.name),
  );
  return allSkills.filter(
    (skill) => skill.origin === "user" && !repoNames.has(skill.name),
  );
}

function listPromotableUserSkills(
  api: ExtensionAPI | null = commandApi,
): string {
  const skills = promotableUserSkills(api);
  if (skills.length === 0)
    return "No user skills are promotable; every user skill name already exists in repo skills.";
  return [
    "Promotable user skills:",
    ...skills.map((s) => `  ${s.name} — ${s.description ?? s.type}`),
  ].join("\n");
}

function listAllSkills(api: ExtensionAPI | null = commandApi): string {
  loadSkills(true, api);
  if (allSkills.length === 0) return "No skills loaded.";
  const groups = new Map<string, SkillEntry[]>();
  for (const s of allSkills) {
    const key = s.sourceDir || s.type;
    const group = groups.get(key);
    if (group) group.push(s);
    else groups.set(key, [s]);
  }
  const lines: string[] = [];
  for (const [group, entries] of [...groups.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    lines.push(`${group}:`);
    for (const s of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const label = s.targetTool ? `${s.name} -> ${s.targetTool}` : s.name;
      const desc = s.description ? ` — ${s.description}` : "";
      lines.push(`  ${label} (${s.tokenCost} tok, ${s.origin})${desc}`);
    }
    lines.push("");
  }
  lines.push(`Total: ${allSkills.length} entries`);
  return lines.join("\n");
}

function registerSkillCommands(pi: ExtensionAPI): void {
  let registered = registeredSkillCommands.get(pi);
  if (!registered) {
    registered = new Set<string>();
    registeredSkillCommands.set(pi, registered);
  }
  for (const skill of allSkills) {
    const commandNames = skillNameAliases(skill.name);
    for (const commandName of commandNames) {
      const command = `skill:${commandName}`;
      if (registered.has(command)) continue;
      pi.registerCommand(command, {
        description: skill.description ?? `Load skill: ${skill.name}`,
        handler: async (_args, ctx) => {
          loadSkills(true, pi);
          const current =
            explicitSkills.get(commandName) ??
            explicitSkills.get(commandName.toLowerCase()) ??
            explicitSkills.get(normalizeSkillName(commandName)) ??
            allSkills.find((candidate) => candidate.name === commandName);
          if (current) explicitSkillLoaders.get(pi)?.(current, ctx);
        },
      });
      registered.add(command);
    }
  }
}

export default function (pi: ExtensionAPI) {
  commandApi = pi;
  loadSkills(true, pi);
  registerSkillCommands(pi);

  const loadExplicitSkill = (
    skill: SkillEntry,
    ctx: ExtensionContext,
  ): void => {
    pi.sendUserMessage(explicitSkillPrompt(skill), { deliverAs: "steer" });
    if (ctx.hasUI) ctx.ui.notify(`Loaded skill: ${skill.name}`, "info");
  };
  explicitSkillLoaders.set(pi, loadExplicitSkill);

  pi.registerCommand("skill-budgets", {
    description:
      "Set persisted skill injection budgets: /skill-budgets <knowledge-tokens> <tool-tokens>",
    handler: async (args, ctx) => {
      const parts = String(args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const currentKnowledge = persistedBudget("knowledgeTokenBudget") ?? 200;
      const currentTools = persistedBudget("skillTokenBudget") ?? 300;
      if (parts.length === 0) {
        ctx.ui?.notify?.(
          `Skill injection budgets: knowledge=${currentKnowledge}, tools=${currentTools}. Usage: /skill-budgets <knowledge-tokens> <tool-tokens>`,
          "info",
        );
        return;
      }
      if (parts.length !== 2) {
        ctx.ui?.notify?.(
          "Usage: /skill-budgets <knowledge-tokens> <tool-tokens>",
          "warning",
        );
        return;
      }
      const knowledge = Number(parts[0]);
      const tools = Number(parts[1]);
      if (
        !Number.isInteger(knowledge) ||
        !Number.isInteger(tools) ||
        knowledge < 0 ||
        tools < 0
      ) {
        ctx.ui?.notify?.(
          "Budgets must be non-negative integer token counts.",
          "warning",
        );
        return;
      }
      const r = await setPersistedBudgets(knowledge, tools);
      if (r.ok) {
        ctx.ui?.notify?.(
          `Skill injection budgets set to knowledge=${knowledge}, tools=${tools}.`,
          "info",
        );
      } else {
        ctx.ui?.notify?.(
          `Could not update settings: ${r.error ?? "unknown error"}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("skills", {
    description: "List all available skills",
    handler: async (_args, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(listAllSkills(pi), "info");
    },
  });

  pi.registerCommand("promote-user-skill", {
    description:
      "Copy a user-level skill into repo skills/user/ after duplicate checks",
    handler: async (args, ctx) => {
      loadSkills(true, pi);
      const raw = String(args ?? "").trim();
      if (!raw) {
        ctx.ui?.notify?.(listPromotableUserSkills(pi), "info");
        return;
      }
      const force = /(?:^|\s)--force(?:\s|$)/.test(raw);
      const name = raw.replace(/(?:^|\s)--force(?:\s|$)/g, " ").trim();
      const skill = allSkills.find(
        (s) => s.origin === "user" && s.name === name,
      );
      if (!skill) {
        ctx.ui?.notify?.(`Unknown user skill: ${name}`, "error");
        return;
      }
      const sameName = allSkills.find(
        (s) => s.origin === "repo" && s.name === skill.name,
      );
      if (sameName && !force) {
        ctx.ui?.notify?.(
          `Repo skill named '${skill.name}' already exists. Use --force with a renamed user skill; not overwriting.`,
          "warning",
        );
        return;
      }
      const nearDup = allSkills.find(
        (s) =>
          s.origin === "repo" &&
          s.description &&
          skill.description &&
          s.description.toLowerCase() === skill.description.toLowerCase(),
      );
      if (nearDup && !force) {
        ctx.ui?.notify?.(
          `Possible duplicate of repo skill '${nearDup.name}' by description. Rename/refine it or rerun with --force.`,
          "warning",
        );
        return;
      }
      const srcDir = statSync(skill.path).isDirectory()
        ? skill.path
        : dirname(skill.path);
      const dest = join(repoSkillsRoot(), "user", skill.name);
      if (existsSync(dest) && !force) {
        ctx.ui?.notify?.(
          `Destination exists: ${dest}. Not overwriting; use --force only after resolving conflicts.`,
          "warning",
        );
        return;
      }
      copyDir(srcDir, dest);
      loadSkills(true, pi);
      ctx.ui?.notify?.(
        `Promoted user skill '${skill.name}' to ${dest}`,
        "info",
      );
    },
  });

  pi.registerCommand("skill", {
    description: "Load a skill by name (also available as /skill:<name>)",
    getArgumentCompletions: (prefix) => {
      loadSkills(false, pi);
      const p = prefix.toLowerCase();
      const matches = allSkills
        .filter((s) => s.name.toLowerCase().startsWith(p))
        .map((s) => ({
          value: s.name,
          label: s.name,
          description: s.description ?? s.type,
        }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const skill = findExplicitSkill(args, pi);
      if (!skill) {
        if (ctx.hasUI)
          ctx.ui.notify(`Unknown skill: ${args.trim() || "<empty>"}`, "error");
        return;
      }
      loadExplicitSkill(skill, ctx);
    },
  });

  pi.registerTool({
    // Verb-prefixed like list_subagents / list_tools (and distinct from the
    // /skills and /skill COMMANDS, which keep their short human-facing
    // names).
    name: "list_skills",
    label: "List Skills",
    description: "List all available skills.",
    promptSnippet: "list_skills(): list installed skills.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: listAllSkills(pi) }],
        details: {},
      };
    },
  });

  pi.on("tool_result", async (event) => {
    const name = event.toolName || (event as { name?: string }).name;
    if (typeof name === "string") {
      const idx = recentToolCalls.indexOf(name);
      if (idx !== -1) recentToolCalls.splice(idx, 1);
      recentToolCalls.unshift(name);
      if (recentToolCalls.length > 8) recentToolCalls.length = 8;
    }
    lastFailedTool =
      event.isError === true && typeof name === "string" ? name : null;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    userTurn += 1;
    loadSkills(false, pi);
    if (allSkills.length === 0) return;
    const opts = getLittleCoderOptions(
      (event as unknown as { systemPromptOptions?: Record<string, unknown> })
        .systemPromptOptions,
    );
    const basePrompt = event.systemPrompt ?? "";
    const contextLimit: number = opts.contextLimit ?? 8192;
    // Compute this once per turn; the long-conversation warning below reuses it.
    const contextTokens = estimateTokens(basePrompt.length);
    if (contextTokens > contextLimit * 0.4) {
      try {
        ctx.ui?.notify?.(
          `skill-inject: base prompt exceeds 40% context limit (${contextLimit}); skipping skill injection this turn`,
          "info",
        );
      } catch {}
      return;
    }

    let allowedList: string[] | undefined = opts.allowedTools;
    if (!allowedList && process.env.LITTLE_CODER_ALLOWED_TOOLS)
      allowedList = process.env.LITTLE_CODER_ALLOWED_TOOLS.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const allowed =
      allowedList && allowedList.length > 0 ? new Set(allowedList) : undefined;

    const prompt = event.prompt ?? "";
    const modeHint = looksLikeReviewTask(basePrompt)
      ? "review mode code review"
      : "";
    const selectionPrompt = `${prompt}\n${modeHint}`;
    const refBudget: number = opts.isSubtask
      ? 0
      : (opts.knowledgeTokenBudget ??
        persistedBudget("knowledgeTokenBudget") ??
        200);
    const refSelection =
      refBudget > 0
        ? selectReferenceSkills(selectionPrompt, refBudget)
        : { selected: [], skippedBudget: [] };
    const refs = refSelection.selected;
    const requiredTools = Array.from(
      new Set([
        ...(Array.isArray(opts.requiredTools) ? opts.requiredTools : []),
        ...refs.flatMap((s) => s.requiresTools),
      ]),
    );
    const baseToolBudget: number =
      opts.skillTokenBudget ?? persistedBudget("skillTokenBudget") ?? 300;
    const toolBudget = userTurn === 1 ? baseToolBudget * 2 : baseToolBudget;
    const toolSelection =
      toolBudget > 0
        ? selectToolSkills(selectionPrompt, toolBudget, allowed, requiredTools)
        : { selected: [], skippedBudget: [], suppressedRecent: [] };
    const tools = toolSelection.selected;
    const researchTask = looksLikeResearchTask(prompt);
    const shouldWarnLong =
      (contextTokens > contextLimit * 0.75 || userTurn >= 16) &&
      userTurn - longConversationLastWarnTurn >= 6;
    if (shouldWarnLong) longConversationLastWarnTurn = userTurn;
    if (
      tools.length === 0 &&
      refs.length === 0 &&
      !researchTask &&
      !shouldWarnLong &&
      toolSelection.skippedBudget.length === 0 &&
      refSelection.skippedBudget.length === 0 &&
      toolSelection.suppressedRecent.length === 0
    )
      return;

    const key = JSON.stringify([
      catalogRevision,
      tools
        .map((skill) => [
          skill.origin,
          skill.path,
          skill.targetTool ?? skill.name,
        ])
        .sort(),
      refs.map((skill) => [skill.origin, skill.path, skill.name]).sort(),
    ]);
    let cachedBlock = getCachedSelectionBlock(key);
    if (cachedBlock === undefined) {
      const block = buildBlock(tools, refs);
      cachedBlock = { block, tokenCost: estimateTokens(block.length) };
      cacheSelectionBlock(key, cachedBlock);
    }
    const directive = researchTask ? RESEARCH_DIRECTIVE : "";
    for (const s of [...tools, ...refs]) {
      const key = s.targetTool ?? `${s.origin}:${s.path}:${s.name}`;
      recentInjected.set(key, userTurn);
    }

    try {
      const parts: string[] = [];
      if (tools.length > 0)
        parts.push(
          `+${tools.length} tools [${tools.map((s) => s.targetTool).join(",")}]`,
        );
      if (refs.length > 0)
        parts.push(
          `+${refs.length} refs [${refs.map((s) => s.name).join(",")}]`,
        );
      if (toolSelection.skippedBudget.length > 0)
        parts.push(
          `skipped tools budget [${toolSelection.skippedBudget.map((s) => s.targetTool ?? s.name).join(",")}]`,
        );
      if (refSelection.skippedBudget.length > 0)
        parts.push(
          `skipped refs budget [${refSelection.skippedBudget.map((s) => s.name).join(",")}]`,
        );
      if (toolSelection.suppressedRecent.length > 0)
        parts.push(
          `suppressed recent [${toolSelection.suppressedRecent.map((s) => s.targetTool ?? s.name).join(",")}]`,
        );
      if (researchTask) parts.push("+research-directive");
      if (shouldWarnLong)
        parts.push("long session: consider /compact or a fresh session");
      ctx.ui.notify(`skill-inject: ${parts.join(" ")}`, "info");
    } catch {}

    return { systemPrompt: basePrompt + cachedBlock.block + directive };
  });
}
