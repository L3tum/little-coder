// Conservative shell path expansion used by the permission gate.
//
// The bash scanner has already rejected command substitution. This module
// only resolves parameter forms whose values can be bounded without running
// shell code: environment variables, simple ${NAME:-word} defaults, and
// nested parameter references. It deliberately returns null for anything
// it cannot prove (arithmetic, arrays, indirect expansion, substitutions,
// and values containing whitespace that could split into another argument).

import { globSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";

// Quote metadata lives in the symbol namespace, not in the shell-variable
// namespace. A user can therefore name (or unset) any string variable,
// including __proto__, without changing the inspector's metadata.
const LITERAL_PARAMETERS = Symbol("little-coder-literal-parameters");
const QUOTED_TILDE = Symbol("little-coder-quoted-tilde");

export type ShellVariables = Readonly<Record<string, string | undefined>> & {
  [LITERAL_PARAMETERS]?: "1";
  [QUOTED_TILDE]?: "1";
};

/** Clone into a null-prototype record so __proto__ is an ordinary variable. */
export function cloneShellVariables(
  variables?: ShellVariables,
): ShellVariables {
  const next = Object.create(null) as ShellVariables;
  if (variables) Object.assign(next, variables);
  return next;
}

function setMarker(
  variables: ShellVariables | undefined,
  marker: typeof LITERAL_PARAMETERS | typeof QUOTED_TILDE,
): ShellVariables {
  const next = cloneShellVariables(variables);
  Object.defineProperty(next, marker, {
    value: "1",
    enumerable: true,
    configurable: true,
  });
  return next;
}

export function withoutPathVariableExpansion(
  variables?: ShellVariables,
): ShellVariables {
  return setMarker(variables, LITERAL_PARAMETERS);
}

export function withoutQuotedTildeExpansion(
  variables?: ShellVariables,
): ShellVariables {
  return setMarker(variables, QUOTED_TILDE);
}

/** Define an own property even when the name is __proto__. */
export function setShellVariable(
  variables: ShellVariables,
  name: string,
  value: string | undefined,
): void {
  Object.defineProperty(variables, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function hasLiteralParameterExpansion(
  variables?: ShellVariables,
): boolean {
  return variables?.[LITERAL_PARAMETERS] === "1";
}

export function hasQuotedTildeExpansion(variables?: ShellVariables): boolean {
  return variables?.[QUOTED_TILDE] === "1";
}

export interface ShellExpansionBudget {
  steps: number;
  output: number;
  depth: number;
}

/** Create a budget owned by one gate decision (or one standalone expansion). */
export function createShellExpansionBudget(): ShellExpansionBudget {
  return { steps: 0, output: 0, depth: 0 };
}

export interface PathExpansionOptions {
  cwd: string;
  home?: string;
  /** Tracked OLDPWD; null explicitly means that it is unset. */
  oldPwd?: string | null;
  env?: NodeJS.ProcessEnv;
  /** Variables assigned by earlier commands in the same shell invocation. */
  variables?: ShellVariables;
  /** Internal: share the cumulative budget across one gate decision. */
  budget?: ShellExpansionBudget;
  /** Internal: use lossless quote semantics instead of legacy marker guards. */
  ignoreLegacyMarkers?: boolean;
}

export interface VariableValue {
  set: boolean;
  value: string;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

function trackedVariable(
  name: string,
  options: PathExpansionOptions,
): VariableValue | null {
  const variables = options.variables;
  if (!variables || !Object.prototype.hasOwnProperty.call(variables, name))
    return null;
  const value = variables[name];
  return value === undefined ? { set: false, value: "" } : { set: true, value };
}

function shellHomeOption(options: PathExpansionOptions): string {
  if (options.home !== undefined) return options.home;
  const env = options.env ?? process.env;
  const envHome = Object.prototype.hasOwnProperty.call(env, "HOME")
    ? env.HOME
    : undefined;
  if (envHome !== undefined) return envHome;
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

function lookupVariable(
  name: string,
  options: PathExpansionOptions,
): VariableValue {
  // A tracked assignment/unset is authoritative, including for the special
  // shell variables HOME, PWD and OLDPWD.
  const tracked = trackedVariable(name, options);
  if (tracked) return tracked;
  if (name === "HOME") {
    return { set: true, value: shellHomeOption(options) };
  }
  if (name === "PWD") return { set: true, value: options.cwd };
  if (name === "OLDPWD") {
    const env = options.env ?? process.env;
    const value =
      options.oldPwd !== undefined
        ? options.oldPwd
        : Object.prototype.hasOwnProperty.call(env, "OLDPWD")
          ? env.OLDPWD
          : undefined;
    return value === undefined || value === null
      ? { set: false, value: "" }
      : { set: true, value };
  }

  const env = options.env ?? process.env;
  const value = Object.prototype.hasOwnProperty.call(env, name)
    ? env[name]
    : undefined;
  return value === undefined ? { set: false, value: "" } : { set: true, value };
}

/** Read a shell variable with tracked assignment/unset precedence. */
export function getShellVariable(
  name: string,
  options: PathExpansionOptions,
): VariableValue {
  return lookupVariable(name, options);
}

const OPERATORS = [":-", ":=", ":+", ":?", "-", "=", "+", "?"] as const;

/**
 * Expand the parameter references in one already-shell-scanned path word.
 * Returns null when the result cannot be bounded safely. Tilde expansion is
 * intentionally left to the caller so a tilde produced by a variable value
 * is not mistakenly treated as a tilde in the original shell word.
 */
export function expandPathVariables(
  token: string,
  options: PathExpansionOptions,
): string | null {
  if (token.includes("`")) return null;
  if (
    !options.ignoreLegacyMarkers &&
    hasLiteralParameterExpansion(options.variables) &&
    token.includes("$")
  )
    return null;
  try {
    const result = expandShellRawWord(
      token,
      options,
      options.budget ?? newShellBudget(),
      {
        stringMode: true,
        expandTilde: false,
      },
    );
    if (result.kind === "invalid") return null;
    // The string API historically represented an empty unquoted expansion
    // as "". Segment inspection uses the richer result and removes it.
    return result.kind === "removed" ? "" : result.word.text;
  } catch {
    return null;
  }
}

// ── Lossless shell-word expansion for permission inspection ───────────────
// The public scanner API intentionally returns flattened strings. The gate
// also uses the raw segments when metadata is requested, and expands those
// words here. This pass keeps quote/escape boundaries, removes only truly
// empty unquoted expansions, and never treats an expanded value as shell
// syntax. Unsupported forms return null (the caller fails closed).

const MAX_SHELL_DEPTH = 16;
const MAX_SHELL_STEPS = 4096;
const MAX_SHELL_OUTPUT = 65_536;
const MAX_SHELL_WORDS = 512;
const MAX_SHELL_REDIRECTS = 64;
const MAX_SHELL_INPUT = 65_536;

class ShellExpansionOverflow extends Error {}

type ShellBudget = ShellExpansionBudget;

function newShellBudget(): ShellBudget {
  return createShellExpansionBudget();
}

function shellStep(budget: ShellBudget, amount = 1): void {
  budget.steps += amount;
  if (budget.steps > MAX_SHELL_STEPS) throw new ShellExpansionOverflow();
}

function shellAppend(budget: ShellBudget, text: string): void {
  if (text.length > MAX_SHELL_OUTPUT - budget.output)
    throw new ShellExpansionOverflow();
  shellStep(budget, Math.max(1, text.length));
  budget.output += text.length;
}

/**
 * Charge the previous-value copy made by an append assignment. The appended
 * text was already charged by word expansion; this closes the remaining
 * cumulative-state gap for values inherited from the environment.
 */
export function appendShellStateValue(
  budget: ShellExpansionBudget,
  previous: string,
  addition: string,
): string | null {
  if (previous.length + addition.length > MAX_SHELL_OUTPUT) return null;
  if (previous.length > MAX_SHELL_OUTPUT - budget.output) return null;
  try {
    shellAppend(budget, previous);
  } catch {
    return null;
  }
  return `${previous}${addition}`;
}

export interface ShellWord {
  /** The word Bash passes after quote removal and expansion. */
  text: string;
  /** Whether a quote or escape made an empty word significant. */
  quoted: boolean;
  /** Whether the leading tilde came from the original shell word. */
  tildeExpanded?: boolean;
}

interface ShellGlobMetadata {
  /** Glob pattern with quoted/escaped metacharacters made literal. */
  pattern: string;
  /** Directory spelling before the first active glob, for argv restoration. */
  directoryPrefix: string;
  /** Whether at least one unquoted glob metacharacter was seen. */
  active: boolean;
  /** Whether a POSIX bracket form needs a more precise parser. */
  unsupported: boolean;
}

// Keep quote metadata out of the public ShellWord shape. In particular, the
// permission inspector must not mistake a quoted `*` for an active glob.
const SHELL_WORD_GLOBS = new WeakMap<ShellWord, ShellGlobMetadata>();
const SHELL_LITERAL_GLOB_WORDS = new WeakSet<ShellWord>();

/** Whether a ShellWord's glob characters are literal argv data. */
export function shellWordGlobsAreLiteral(word: ShellWord): boolean {
  return SHELL_LITERAL_GLOB_WORDS.has(word);
}

export interface ShellRedirect {
  operator: string;
  input: boolean;
  output: boolean;
  hereString: boolean;
  hereDoc: boolean;
  /** Null for heredoc delimiters and fd-only redirects. */
  target: ShellWord | null;
  fdDup: boolean;
  /** Explicit IO_NUMBER, when one was present. */
  fd?: string;
}

export interface ExpandedShellSegment {
  words: ShellWord[];
  redirects: ShellRedirect[];
  /** Whether a non-assignment command word followed leading assignments. */
  hasCommandWord: boolean;
}

interface RawWord {
  kind: "word";
  raw: string;
  start: number;
  end: number;
}

interface RawRedirect {
  kind: "redirect";
  operator: string;
  targetRaw: string;
  input: boolean;
  output: boolean;
  hereString: boolean;
  hereDoc: boolean;
  fd?: string;
}

type RawPiece = RawWord | RawRedirect;

function isShellSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isSpecialShellParameter(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9@*#?!$-]/.test(ch);
}

/** Whether an unquoted brace span is a Bash brace-expansion form. Literal
 * braces (including find's `{}` placeholder) are left for the word parser. */
function isBraceExpansionAt(
  text: string,
  start: number,
  budget: ShellBudget,
): boolean {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    shellStep(budget);
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < text.length && text[i] !== quote) {
        shellStep(budget);
        if (quote === '"' && text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const body = text.slice(start + 1, i);
        return body.includes(",") || body.includes("..");
      }
    }
  }
  return false;
}

/** Skip a balanced ${...} while retaining all of its raw text. */
function rawBracedEnd(
  text: string,
  start: number,
  inDoubleQuotes = false,
): number | null {
  let depth = 1;
  // Quotes inside ${...} are nested word quotes. In a double-quoted outer
  // context a single quote is ordinary, while a double quote opens a nested
  // span; the outer double quote is not closed by that nested span.
  let quote: "'" | '"' | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '"' || (ch === "'" && !inDoubleQuotes)) {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "$" && text[i + 1] === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (ch === "`") return null;
  }
  return null;
}

/** Return the end of one raw shell word, or null for malformed quoting. */
function rawWordEnd(text: string, start: number): number | null {
  let quote: "'" | '"' | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        const end = rawBracedEnd(text, i + 2, true);
        if (end === null) return null;
        i = end - 1;
        continue;
      }
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= text.length) return null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && text[i + 1] === "{") {
      const end = rawBracedEnd(text, i + 2, false);
      if (end === null) return null;
      i = end - 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      // ANSI-C quoting is accepted by the outer scanner. The word expander
      // rejects it when it would affect an inspected argument.
      let j = i + 2;
      let closed = false;
      for (; j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === "'") {
          closed = true;
          break;
        }
      }
      if (!closed) return null;
      i = j;
      continue;
    }
    if (
      isShellSpace(ch) ||
      ch === "<" ||
      ch === ">" ||
      ch === "&" ||
      ch === "|" ||
      ch === ";" ||
      ch === "`"
    )
      return i;
  }
  return quote === null ? text.length : null;
}

function redirectAt(
  text: string,
  start: number,
): { operator: string; end: number } | null {
  const ch = text[start];
  const next = text[start + 1];
  if (ch === "&" && next === ">")
    return {
      operator: text[start + 2] === ">" ? "&>>" : "&>",
      end: start + (text[start + 2] === ">" ? 3 : 2),
    };
  if (ch === "<") {
    if (next === "<") {
      if (text[start + 2] === "<") return { operator: "<<<", end: start + 3 };
      return {
        operator: text[start + 2] === "-" ? "<<-" : "<<",
        end: start + (text[start + 2] === "-" ? 3 : 2),
      };
    }
    if (next === "&") return { operator: "<&", end: start + 2 };
    return { operator: "<", end: start + 1 };
  }
  if (ch === ">") {
    if (next === ">") return { operator: ">>", end: start + 2 };
    if (next === "|") return { operator: ">|", end: start + 2 };
    if (next === "&") return { operator: ">&", end: start + 2 };
    return { operator: ">", end: start + 1 };
  }
  return null;
}

/** Tokenize one already-scanned segment without losing quote delimiters. */
function rawSegmentPieces(raw: string): RawPiece[] | null {
  if (raw.length > MAX_SHELL_INPUT) return null;
  const pieces: RawPiece[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === " " || raw[i] === "\t")) i++;
    if (i >= raw.length) break;
    if (raw[i] === "#") break; // the scanner has already removed the newline
    if (raw[i] === "\n" || raw[i] === "\r") return null;
    const redirect = redirectAt(raw, i);
    if (redirect) {
      const operatorStart = i;
      // An IO_NUMBER immediately adjacent to the operator is not an
      // argument. Keep digits in names such as cat2 and foo2 untouched.
      const previous = pieces[pieces.length - 1];
      const fd =
        previous?.kind === "word" &&
        previous.end === operatorStart &&
        /^\d+$/.test(previous.raw)
          ? previous.raw
          : undefined;
      if (fd !== undefined) pieces.pop();
      i = redirect.end;
      while (i < raw.length && (raw[i] === " " || raw[i] === "\t")) i++;
      if (i >= raw.length || raw[i] === "#" || raw[i] === "\n") return null;
      const targetEnd = rawWordEnd(raw, i);
      if (targetEnd === null || targetEnd === i) return null;
      if (raw[i] === "(") return null;
      const targetRaw = raw.slice(i, targetEnd);
      const hereString = redirect.operator === "<<<";
      const hereDoc = redirect.operator === "<<" || redirect.operator === "<<-";
      pieces.push({
        kind: "redirect",
        operator: redirect.operator,
        targetRaw,
        input: redirect.operator.startsWith("<"),
        output:
          redirect.operator.startsWith(">") ||
          redirect.operator.startsWith("&>"),
        hereString,
        hereDoc,
        fd,
      });
      i = targetEnd;
      continue;
    }
    if (raw[i] === "&" || raw[i] === "|" || raw[i] === ";" || raw[i] === "`")
      return null;
    const end = rawWordEnd(raw, i);
    if (end === null || end === i) return null;
    pieces.push({ kind: "word", raw: raw.slice(i, end), start: i, end });
    i = end;
  }
  return pieces;
}

type ShellWordResult =
  { kind: "word"; word: ShellWord } | { kind: "removed" } | { kind: "invalid" };

interface ShellFragment {
  text: string;
  quoted: boolean;
  tildeExpanded?: boolean;
  globPattern?: string;
  globActive?: boolean;
}

interface ShellClassPart {
  ch: string;
  active: boolean;
}

interface ShellWordBuilder {
  text: string;
  touched: boolean;
  quoted: boolean;
  keepEmpty: boolean;
  assignmentRhs: boolean;
  tildeAllowed: boolean;
  tildeExpanded: boolean;
  globPattern: string;
  globActive: boolean;
  globDirectoryPrefix: string;
  globInClass: boolean;
  globClassContent: number;
  globClassNegated: boolean;
  globClassStart: number;
  globClassParts: ShellClassPart[] | null;
  globClassUnsupported: boolean;
  /** Whether this is a full segment, rather than a legacy string expansion. */
  globExpansion: boolean;
}

interface ShellWordMode {
  fragment?: boolean;
  assignmentWord?: boolean;
  expandTilde?: boolean;
  stringMode?: boolean;
  inDoubleQuotes?: boolean;
}

function shellMarkQuote(builder: ShellWordBuilder): void {
  builder.touched = true;
  builder.quoted = true;
  builder.keepEmpty = true;
  builder.tildeAllowed = false;
}

function shellEncodeOutsideGlobChar(ch: string, active: boolean): string {
  if (active && (ch === "*" || ch === "?" || ch === "[")) return ch;
  if (ch === "*") return "[*]";
  if (ch === "?") return "[?]";
  if (ch === "[") return "[[]";
  if (ch === "]") return "[]]";
  return ch;
}

/** Encode a closed bracket expression without losing quoted class literals. */
function shellClosedClassPattern(parts: ShellClassPart[]): string | null {
  let start = 0;
  let negated = false;
  if (parts[0]?.active && (parts[0].ch === "!" || parts[0].ch === "^")) {
    negated = true;
    start = 1;
  }
  const content = parts.slice(start);
  const close = content.find((part) => part.ch === "]");
  const others = content.filter((part) => part.ch !== "]");
  const specials: ShellClassPart[] = [];
  const specialChars = new Set<string>();
  const normal: ShellClassPart[] = [];
  for (let index = 0; index < others.length; index++) {
    const part = others[index];
    const boundaryHyphen =
      part.active &&
      part.ch === "-" &&
      (index === 0 || index === others.length - 1);
    if (
      (!part.active &&
        (part.ch === "!" || part.ch === "^" || part.ch === "-")) ||
      boundaryHyphen
    ) {
      if (!specialChars.has(part.ch)) {
        specialChars.add(part.ch);
        specials.push(part);
      }
    } else {
      normal.push(part);
    }
  }
  const hasRange = normal.some(
    (part, index) => part.ch === "-" && index > 0 && index < normal.length - 1,
  );
  if (hasRange && specials.length > 0) return null;
  if (content.some((part) => part.ch === "[") && (specials.length > 0 || close))
    return null;
  const body = [...(close ? [close] : []), ...normal, ...specials];
  // A leading ! or ^ would become a negation after quote removal. Rotate
  // such literals behind a real class member; if there is no safe member,
  // the caller fails closed rather than guessing at the class meaning.
  if (!negated) {
    const firstSafe = body.findIndex(
      (part) => part.ch !== "!" && part.ch !== "^",
    );
    if (firstSafe < 0) return null;
    if (firstSafe > 0) body.push(...body.splice(0, firstSafe));
  }
  if (body.length === 0) return null;
  return `${negated ? "[!" : "["}${body.map((part) => part.ch).join("")}]`;
}

function shellCorrectClosedClass(builder: ShellWordBuilder): void {
  const parts = builder.globClassParts ?? [];
  const encoded = shellClosedClassPattern(parts);
  const prefix = builder.globPattern.slice(0, builder.globClassStart);
  if (encoded === null) builder.globClassUnsupported = true;
  else builder.globPattern = prefix + encoded;
  builder.globClassParts = null;
  builder.globClassStart = -1;
  builder.globInClass = false;
}

function shellCorrectUnclosedClass(builder: ShellWordBuilder): void {
  const parts = builder.globClassParts ?? [];
  const encoded = ["[[]"]; // an unmatched [ is literal in Bash
  for (const part of parts) {
    if (part.active && part.ch === "[") builder.globClassUnsupported = true;
    encoded.push(shellEncodeOutsideGlobChar(part.ch, part.active));
  }
  builder.globPattern =
    builder.globPattern.slice(0, builder.globClassStart) + encoded.join("");
  builder.globClassParts = null;
  builder.globClassStart = -1;
  builder.globInClass = false;
}

/** Append one character to the pathname pattern, retaining quote boundaries. */
function shellAppendGlobChar(
  builder: ShellWordBuilder,
  ch: string,
  active: boolean,
  textBefore: string,
): void {
  const isGlob = ch === "*" || ch === "?" || ch === "[";
  if (active && isGlob && !builder.globActive) {
    builder.globActive = true;
    const slash = textBefore.lastIndexOf("/");
    builder.globDirectoryPrefix =
      slash >= 0 ? textBefore.slice(0, slash + 1) : "";
  }

  if (ch === "[" && active && !builder.globInClass) {
    builder.globClassStart = builder.globPattern.length;
    builder.globClassParts = [];
    builder.globPattern += "[";
    builder.globInClass = true;
    builder.globClassContent = 0;
    builder.globClassNegated = false;
    return;
  }
  if (builder.globInClass) {
    // A leading ] is literal; only a later unquoted ] closes the expression.
    // An initial ! or ^ negates the expression without counting as content.
    if (ch === "]" && builder.globClassContent > 0 && active) {
      shellCorrectClosedClass(builder);
      builder.globClassContent = 0;
      builder.globClassNegated = false;
      return;
    }
    builder.globClassParts?.push({ ch, active });
    builder.globPattern += ch;
    if (
      active &&
      builder.globClassContent === 0 &&
      !builder.globClassNegated &&
      (ch === "!" || ch === "^")
    ) {
      builder.globClassNegated = true;
    } else {
      builder.globClassContent++;
    }
    return;
  }
  if (active && isGlob) {
    builder.globPattern += ch;
    return;
  }
  // fs.globSync uses minimatch-style bracket expressions. Bracket forms are
  // reliable on POSIX where a backslash before *, ? or [ is not a portable
  // literal escape in the Node glob implementation.
  if (ch === "*") builder.globPattern += "[*]";
  else if (ch === "?") builder.globPattern += "[?]";
  else if (ch === "[") builder.globPattern += "[[]";
  else if (ch === "]") builder.globPattern += "[]]";
  else builder.globPattern += ch;
}

function shellAppendGlobText(
  builder: ShellWordBuilder,
  text: string,
  active: boolean,
): void {
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    const firstActiveGlob =
      active && (ch === "*" || ch === "?" || ch === "[") && !builder.globActive;
    shellAppendGlobChar(
      builder,
      ch,
      active,
      firstActiveGlob ? builder.text + text.slice(0, index) : "",
    );
  }
}

function shellAppendLiteral(
  builder: ShellWordBuilder,
  budget: ShellBudget,
  text: string,
  globMode: "literal" | "active" = "literal",
): void {
  if (text.length === 0) return;
  shellAppend(budget, text);
  shellAppendGlobText(builder, text, globMode === "active");
  builder.text += text;
  builder.touched = true;
  builder.tildeAllowed = false;
}

function shellFinishWord(builder: ShellWordBuilder): ShellWordResult {
  if (
    !builder.touched ||
    (builder.text === "" && !builder.keepEmpty && !builder.tildeExpanded)
  )
    return { kind: "removed" };
  if (builder.globInClass) shellCorrectUnclosedClass(builder);
  const word: ShellWord = {
    text: builder.text,
    quoted: builder.quoted || builder.keepEmpty,
    tildeExpanded: builder.tildeExpanded,
  };
  const posixClass = /\[\[[:.=]/.test(builder.text);
  const extglob = !builder.quoted && /[!@+?*]\(/.test(builder.text);
  // Node's native glob parser understands POSIX bracket classes. The
  // character-at-a-time builder above intentionally does not; when the whole
  // word was unquoted, the quote-stripped text is already the native pattern.
  const nativePattern =
    posixClass && !builder.quoted && !builder.tildeExpanded
      ? builder.text
      : null;
  const globMetadata: ShellGlobMetadata = {
    pattern: nativePattern ?? builder.globPattern,
    directoryPrefix: builder.globDirectoryPrefix,
    active: builder.globActive || extglob,
    unsupported:
      (posixClass && nativePattern === null) ||
      extglob ||
      builder.globClassUnsupported,
  };
  SHELL_WORD_GLOBS.set(word, globMetadata);
  return { kind: "word", word };
}

function shellHomeForUser(username: string): string | null {
  try {
    for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const fields = line.split(":");
      if (fields[0] === username && fields[5]) return fields[5];
    }
  } catch {
    // Fall through to the current user's home below.
  }
  try {
    if (userInfo().username === username) return userInfo().homedir;
  } catch {
    // Unknown users are unresolved and fail closed.
  }
  return null;
}

function shellTildeBase(
  username: string,
  options: PathExpansionOptions,
): string | null {
  if (username === "") {
    const tracked = trackedVariable("HOME", options);
    if (tracked?.set) return tracked.value;
    if (tracked) {
      // Parameter expansion of an unset HOME is empty, but Bash's tilde
      // expansion falls back to the passwd entry. options.home is the
      // caller's hermetic passwd-home override when one was supplied.
      if (options.home !== undefined) return options.home;
      try {
        return userInfo().homedir;
      } catch {
        return homedir();
      }
    }
    return shellHomeOption(options);
  }
  if (username === "+" || username === "-") {
    const name = username === "+" ? "PWD" : "OLDPWD";
    const tracked = trackedVariable(name, options);
    if (tracked) return tracked.set ? tracked.value : null;
    if (username === "+") return options.cwd;
    if (options.oldPwd !== undefined) return options.oldPwd;
    const env = options.env ?? process.env;
    const old = Object.prototype.hasOwnProperty.call(env, "OLDPWD")
      ? env.OLDPWD
      : undefined;
    return old === undefined ? null : old;
  }
  return shellHomeForUser(username);
}

function shellNeedsSplitting(
  value: string,
  options: PathExpansionOptions,
): boolean {
  const ifsVariable = lookupVariable("IFS", options);
  const ifs = ifsVariable.set ? ifsVariable.value : " \t\n";
  if (ifs === "") return false;
  for (const ch of value) if (ifs.includes(ch)) return true;
  return false;
}

function shellAppendFragment(
  builder: ShellWordBuilder,
  budget: ShellBudget,
  fragment: ShellFragment,
  options: PathExpansionOptions,
  outerQuoted: boolean,
): boolean {
  shellStep(budget);
  builder.touched = true;
  if (fragment.text.includes("\0")) return false;
  if (fragment.quoted) {
    builder.quoted = true;
    builder.keepEmpty = true;
  }
  if (fragment.tildeExpanded) builder.tildeExpanded = true;
  if (fragment.text.length > 0) {
    if (fragment.text.length > MAX_SHELL_OUTPUT - budget.output)
      throw new ShellExpansionOverflow();
    const valueHasGlob =
      fragment.text.includes("*") ||
      fragment.text.includes("?") ||
      fragment.text.includes("[");
    if (
      !outerQuoted &&
      !fragment.quoted &&
      shellNeedsSplitting(fragment.text, options)
    )
      return false;
    if (
      !outerQuoted &&
      ((!builder.globExpansion &&
        ((!fragment.quoted && valueHasGlob) || fragment.globActive === true)) ||
        (fragment.globActive === true && fragment.globPattern !== undefined))
    )
      return false;
    // A bracket expression cannot be safely joined to an expanded fragment
    // without retaining the fragment's character-level quote metadata.
    if (builder.globInClass && fragment.text.length > 0) return false;
    shellAppend(budget, fragment.text);
    if (outerQuoted) {
      // The outer double quotes make every character in the value literal.
      shellAppendGlobText(builder, fragment.text, false);
    } else if (fragment.globPattern !== undefined) {
      // The fragment already carries literal bracket encodings for any
      // quoted/escaped glob characters.
      builder.globPattern += fragment.globPattern;
    } else {
      // A full segment performs pathname expansion after parameter expansion.
      // Legacy string expansion retains its old fail-closed behavior for an
      // unquoted value containing glob characters.
      shellAppendGlobText(builder, fragment.text, !fragment.quoted);
    }
    builder.text += fragment.text;
  }
  builder.tildeAllowed = false;
  return true;
}

function shellFragmentFromWord(result: ShellWordResult): ShellFragment | null {
  if (result.kind === "invalid") return null;
  if (result.kind === "removed") return { text: "", quoted: false };
  const glob = SHELL_WORD_GLOBS.get(result.word);
  return {
    text: result.word.text,
    quoted: result.word.quoted,
    tildeExpanded: result.word.tildeExpanded,
    globPattern: glob?.pattern,
    globActive: glob?.active,
  };
}

function expandShellBraced(
  inner: string,
  options: PathExpansionOptions,
  budget: ShellBudget,
  inDoubleQuotes: boolean,
): ShellFragment | null {
  if (budget.depth >= MAX_SHELL_DEPTH) return null;
  shellStep(budget);
  const nameMatch = NAME.exec(inner);
  if (!nameMatch) return null;
  const name = nameMatch[0];
  const rest = inner.slice(name.length);
  const variable = lookupVariable(name, options);
  if (rest === "")
    return { text: variable.set ? variable.value : "", quoted: false };
  const operator = OPERATORS.find((candidate) => rest.startsWith(candidate));
  if (!operator) return null;
  const word = rest.slice(operator.length);
  const colon = operator.startsWith(":");
  const missing = !variable.set || (colon && variable.value === "");
  switch (operator) {
    case ":-":
    case "-":
      if (!missing) return { text: variable.value, quoted: false };
      budget.depth++;
      const defaultResult = expandShellRawWord(word, options, budget, {
        fragment: true,
        expandTilde: true,
        inDoubleQuotes,
      });
      budget.depth--;
      return shellFragmentFromWord(defaultResult);
    case ":+":
    case "+":
      if (missing) return { text: "", quoted: false };
      budget.depth++;
      const alternateResult = expandShellRawWord(word, options, budget, {
        fragment: true,
        expandTilde: true,
        inDoubleQuotes,
      });
      budget.depth--;
      return shellFragmentFromWord(alternateResult);
    case ":?":
    case "?":
      return missing ? null : { text: variable.value, quoted: false };
    // Assignment and all other parameter operators need mutation or value
    // semantics that this read-only inspector does not model.
    default:
      return null;
  }
}

function expandShellRawWord(
  raw: string,
  options: PathExpansionOptions,
  budget: ShellBudget,
  mode: ShellWordMode = {},
): ShellWordResult {
  if (raw.length > MAX_SHELL_INPUT || budget.depth > MAX_SHELL_DEPTH) {
    return { kind: "invalid" };
  }
  const builder: ShellWordBuilder = {
    text: "",
    touched: false,
    quoted: false,
    keepEmpty: false,
    assignmentRhs: false,
    tildeAllowed: mode.expandTilde !== false,
    tildeExpanded: false,
    globPattern: "",
    globActive: false,
    globDirectoryPrefix: "",
    globInClass: false,
    globClassContent: 0,
    globClassNegated: false,
    globClassStart: -1,
    globClassParts: null,
    globClassUnsupported: false,
    globExpansion: mode.stringMode !== true,
  };
  let quote: "'" | '"' | null = null;
  let i = 0;
  if (mode.assignmentWord) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/.exec(raw);
    if (assignment) {
      shellAppendLiteral(builder, budget, assignment[0]);
      builder.assignmentRhs = true;
      builder.tildeAllowed = mode.expandTilde !== false;
      i = assignment[0].length;
    }
  }
  while (i < raw.length) {
    shellStep(budget);
    const ch = raw[i];
    if (ch === "\0") return { kind: "invalid" };
    if (quote === "'") {
      if (ch === "'") quote = null;
      else shellAppendLiteral(builder, budget, ch);
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "\\") {
        // Backslash defaults are deliberately rejected below when they are
        // inside a parameter word; in an ordinary double-quoted word these
        // are the four Bash escapes plus a retained backslash otherwise.
        const next = raw[i + 1];
        if (next === "\n") {
          i += 2; // backslash-newline is removed, not a literal newline
          continue;
        }
        if (next === undefined) return { kind: "invalid" };
        if (next === "$" || next === '"' || next === "\\" || next === "`") {
          shellAppendLiteral(builder, budget, next);
        } else {
          shellAppendLiteral(builder, budget, ch + next);
        }
        i += 2;
        continue;
      }
      if (ch === "$") {
        builder.tildeAllowed = false;
        const next = raw[i + 1];
        if (next === "{") {
          const end = rawBracedEnd(raw, i + 2, true);
          if (end === null) return { kind: "invalid" };
          budget.depth++;
          const fragment = expandShellBraced(
            raw.slice(i + 2, end - 1),
            options,
            budget,
            true,
          );
          budget.depth--;
          if (
            !fragment ||
            !shellAppendFragment(builder, budget, fragment, options, true)
          )
            return { kind: "invalid" };
          i = end;
          continue;
        }
        const nameMatch = NAME.exec(raw.slice(i + 1));
        if (!nameMatch) {
          if (next === "(" || isSpecialShellParameter(next))
            return { kind: "invalid" };
          shellAppendLiteral(builder, budget, "$");
          i++;
          continue;
        }
        if (nameMatch[0] === "_") return { kind: "invalid" };
        const variable = lookupVariable(nameMatch[0], options);
        if (
          !shellAppendFragment(
            builder,
            budget,
            { text: variable.set ? variable.value : "", quoted: false },
            options,
            true,
          )
        )
          return { kind: "invalid" };
        i += nameMatch[0].length + 1;
        continue;
      }
      if (ch === "`") return { kind: "invalid" };
      shellMarkQuote(builder);
      shellAppendLiteral(builder, budget, ch);
      i++;
      continue;
    }
    if (ch === "\\") {
      // A backslash in a parameter-default word has context-sensitive
      // splitting rules. Reject it rather than guessing at Bash's result.
      if (mode.fragment) return { kind: "invalid" };
      const next = raw[i + 1];
      if (next === "\n") {
        i += 2; // unquoted line continuation
        continue;
      }
      if (next === undefined) return { kind: "invalid" };
      shellMarkQuote(builder);
      shellAppendLiteral(builder, budget, next);
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      shellMarkQuote(builder);
      quote = ch;
      i++;
      continue;
    }
    if (ch === "$") {
      builder.tildeAllowed = false;
      const next = raw[i + 1];
      if (next === "{") {
        const end = rawBracedEnd(raw, i + 2, false);
        if (end === null) return { kind: "invalid" };
        budget.depth++;
        const fragment = expandShellBraced(
          raw.slice(i + 2, end - 1),
          options,
          budget,
          false,
        );
        budget.depth--;
        if (
          !fragment ||
          !shellAppendFragment(builder, budget, fragment, options, false)
        )
          return { kind: "invalid" };
        i = end;
        continue;
      }
      const nameMatch = NAME.exec(raw.slice(i + 1));
      if (!nameMatch) {
        if (
          next === "(" ||
          next === "'" ||
          next === '"' ||
          isSpecialShellParameter(next)
        )
          return { kind: "invalid" };
        shellAppendLiteral(builder, budget, "$");
        i++;
        continue;
      }
      if (nameMatch[0] === "_") return { kind: "invalid" };
      const variable = lookupVariable(nameMatch[0], options);
      if (
        !shellAppendFragment(
          builder,
          budget,
          { text: variable.set ? variable.value : "", quoted: false },
          options,
          false,
        )
      )
        return { kind: "invalid" };
      i += nameMatch[0].length + 1;
      continue;
    }
    if (ch === "`") return { kind: "invalid" };
    if (ch === "{" && isBraceExpansionAt(raw, i, budget))
      return { kind: "invalid" };
    if (isShellSpace(ch)) {
      if (!mode.stringMode && !mode.inDoubleQuotes) return { kind: "invalid" };
      shellAppendLiteral(builder, budget, ch);
      i++;
      continue;
    }
    if (ch === "~" && mode.expandTilde !== false && builder.tildeAllowed) {
      let end = i + 1;
      while (end < raw.length && /[A-Za-z0-9_+.-]/.test(raw[end])) end++;
      if (end < raw.length && raw[end] !== "/") return { kind: "invalid" };
      const base = shellTildeBase(raw.slice(i + 1, end), options);
      if (base === null || base.startsWith("~")) return { kind: "invalid" };
      builder.touched = true;
      builder.tildeExpanded = true;
      shellAppendLiteral(builder, budget, base);
      i = end;
      builder.tildeAllowed = false;
      continue;
    }
    if (ch === ":" && builder.assignmentRhs) {
      shellAppendLiteral(builder, budget, ch);
      builder.tildeAllowed = mode.expandTilde !== false;
      i++;
      continue;
    }
    shellAppendLiteral(builder, budget, ch, "active");
    i++;
  }
  if (quote !== null) return { kind: "invalid" };
  return shellFinishWord(builder);
}

function shellAssignmentWord(raw: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(raw);
}

/** Restore the directory spelling Bash uses for a matched argv word. */
function shellGlobMatchText(
  match: string,
  metadata: ShellGlobMetadata,
  options: PathExpansionOptions,
): string | null {
  const prefix = metadata.directoryPrefix;
  // With no literal directory prefix, globSync's relative result is already
  // the argv spelling Bash produces (for example `?` -> `a`).
  if (prefix === "") return match;
  try {
    const matchAbsolute = resolve(options.cwd, match);
    const prefixAbsolute = resolve(options.cwd, prefix);
    const matchRelative = relative(prefixAbsolute, matchAbsolute);
    if (matchRelative === "") return prefix;
    if (
      matchRelative === ".." ||
      matchRelative.startsWith(`..${sep}`) ||
      isAbsolute(matchRelative)
    )
      return null;
    return prefix + matchRelative.split(sep).join("/");
  } catch {
    return null;
  }
}

/** Bash requires an explicit leading dot in each matching path component. */
function shellGlobDotAllowed(pattern: string, match: string): boolean | null {
  const normalizedPattern = normalize(pattern).replace(/\/+$/, "") || ".";
  const normalizedMatch = normalize(match).replace(/\/+$/, "") || ".";
  const patternParts = normalizedPattern.split("/");
  const matchParts = normalizedMatch.split("/");
  if (patternParts.length !== matchParts.length) return null;
  for (let index = 0; index < matchParts.length; index++) {
    if (
      matchParts[index].startsWith(".") &&
      !patternParts[index].startsWith(".")
    )
      return false;
  }
  return true;
}

/** Expand one already parameter-expanded word using Bash pathname rules. */
function expandShellWordPathnames(
  word: ShellWord,
  options: PathExpansionOptions,
  budget: ShellBudget,
): ShellWord[] | null {
  const metadata = SHELL_WORD_GLOBS.get(word);
  if (!metadata?.active) return [word];
  if (metadata.unsupported) return null;
  const env = options.env ?? process.env;
  const bashOptions = env.BASHOPTS ?? "";
  if (
    /(?:^|:)(?:nullglob|failglob|globstar|dotglob|extglob|nocaseglob)(?::|$)/.test(
      bashOptions,
    ) ||
    Object.prototype.hasOwnProperty.call(env, "GLOBIGNORE")
  )
    return null;
  // Node's POSIX glob parser treats a literal backslash inconsistently. Do
  // not guess when one is combined with an active glob.
  if (metadata.pattern.includes("\\")) return null;
  let matches: string[];
  const pattern = metadata.pattern.replace(/\*{2,}/g, "*");
  try {
    // Without Bash's globstar option, consecutive stars are just stars within
    // one path component. Collapse them before calling Node's recursive `**`.
    matches = globSync(pattern, { cwd: options.cwd });
  } catch {
    return null;
  }
  // Node includes dotfiles for a few bracket forms where Bash requires an
  // explicit leading dot. Filter those forms before applying nullglob's
  // no-match behavior.
  const filteredMatches: string[] = [];
  for (const match of matches) {
    const allowed = shellGlobDotAllowed(pattern, match);
    if (allowed === null) return null;
    if (allowed) filteredMatches.push(match);
  }
  matches = filteredMatches;
  // With nullglob off, Bash leaves the pattern itself in argv when there are
  // no matches. The unchanged word also lets path inspection fail closed.
  if (matches.length === 0) return [word];
  if (matches.length > MAX_SHELL_WORDS) return null;
  const expanded: ShellWord[] = [];
  for (const match of matches) {
    const text = shellGlobMatchText(match, metadata, options);
    if (text === null) return null;
    try {
      shellAppend(budget, text);
    } catch {
      return null;
    }
    const matchWord: ShellWord = {
      // A trailing slash is part of Bash's argv word for directory-only
      // globs, although fs.globSync removes it from its result.
      text:
        metadata.pattern.endsWith("/") && !text.endsWith("/")
          ? `${text}/`
          : text,
      quoted: word.quoted,
      tildeExpanded: word.tildeExpanded,
    };
    SHELL_LITERAL_GLOB_WORDS.add(matchWord);
    expanded.push(matchWord);
  }
  // Bash sorts pathname matches using the locale collation (with punctuation
  // ignored in the usual UTF-8 locales), rather than Node's code-unit order.
  // This order matters for pattern-leading commands and find verb parsing.
  const locale = env.LC_ALL || env.LC_COLLATE || env.LANG;
  if (!locale || /^(?:C|POSIX)(?:\.|$)/.test(locale)) {
    expanded.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  } else {
    try {
      const collator = new Intl.Collator(
        locale.replace(/_/g, "-").split(/[.@]/)[0] || undefined,
        { ignorePunctuation: true },
      );
      const primary = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, "");
      expanded.sort((a, b) => {
        const aPrimary = primary(a.text);
        const bPrimary = primary(b.text);
        const result =
          aPrimary === bPrimary ? 0 : collator.compare(aPrimary, bPrimary);
        // glibc's UTF-8 collation ignores punctuation for the primary
        // letter key, then uses the original byte spelling as a tie-break.
        return result || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);
      });
    } catch {
      expanded.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    }
  }
  return expanded;
}

/**
 * Expand one raw segment into command words and redirect metadata. The
 * returned words are already quote-stripped and parameter/tilde expanded;
 * empty unquoted expansion-only words are absent.
 */
export function expandShellSegment(
  raw: string,
  options: PathExpansionOptions,
): ExpandedShellSegment | null {
  try {
    const pieces = rawSegmentPieces(raw);
    if (!pieces || pieces.length > MAX_SHELL_WORDS + MAX_SHELL_REDIRECTS)
      return null;
    const budget = options.budget ?? newShellBudget();
    const commandPieces = pieces.filter(
      (piece): piece is RawWord => piece.kind === "word",
    );
    const assignmentWords = new Set<number>();
    let leadingAssignments = true;
    let exportMode = false;
    let unsetMode = false;
    let hasCommandWord = false;
    for (let index = 0; index < commandPieces.length; index++) {
      const rawWord = commandPieces[index].raw;
      if (leadingAssignments && shellAssignmentWord(rawWord)) {
        assignmentWords.add(index);
        continue;
      }
      if (leadingAssignments && rawWord === "export") {
        exportMode = true;
        leadingAssignments = false;
        continue;
      }
      if (index === 0 && rawWord === "unset") {
        leadingAssignments = false;
        exportMode = false;
        unsetMode = true;
        continue;
      }
      if (unsetMode) continue;
      if (exportMode && shellAssignmentWord(rawWord)) {
        assignmentWords.add(index);
        continue;
      }
      leadingAssignments = false;
      exportMode = false;
      hasCommandWord = true;
    }

    const words: ShellWord[] = [];
    for (let index = 0; index < commandPieces.length; index++) {
      const result = expandShellRawWord(
        commandPieces[index].raw,
        options,
        budget,
        { assignmentWord: assignmentWords.has(index) },
      );
      if (result.kind === "invalid") return null;
      if (result.kind === "removed") continue;
      // Assignment values do not undergo pathname expansion in Bash. All
      // other words do, and must be expanded before option/verb parsing.
      const expandedWords = assignmentWords.has(index)
        ? [result.word]
        : expandShellWordPathnames(result.word, options, budget);
      if (!expandedWords) return null;
      for (const word of expandedWords) {
        if (words.length >= MAX_SHELL_WORDS) return null;
        words.push(word);
      }
    }

    const redirects: ShellRedirect[] = [];
    for (const piece of pieces) {
      if (piece.kind !== "redirect") continue;
      if (redirects.length >= MAX_SHELL_REDIRECTS) return null;
      if (piece.hereDoc) {
        redirects.push({
          operator: piece.operator,
          input: true,
          output: false,
          hereString: false,
          hereDoc: true,
          target: null,
          fdDup: false,
          fd: piece.fd,
        });
        continue;
      }
      // Here-string operands are data on stdin, not pathname arguments.
      // Do not feed them through the command's positional inspector.
      if (piece.hereString) {
        // A here-string is data, not a pathname operand, but its word still
        // undergoes parameter expansion (including := mutations). Validate
        // that word so unsupported forms cannot be committed as safe state.
        const targetResult = expandShellRawWord(
          piece.targetRaw,
          options,
          budget,
          { expandTilde: true },
        );
        if (targetResult.kind === "invalid") return null;
        redirects.push({
          operator: piece.operator,
          input: true,
          output: false,
          hereString: true,
          hereDoc: false,
          target: targetResult.kind === "word" ? targetResult.word : null,
          fdDup: false,
          fd: piece.fd,
        });
        continue;
      }
      const targetResult = expandShellRawWord(
        piece.targetRaw,
        options,
        budget,
        {
          expandTilde: true,
        },
      );
      if (targetResult.kind !== "word") return null;
      const target = targetResult.word;
      const fdDup =
        (piece.operator === ">&" || piece.operator === "<&") &&
        /^(?:\d+|-)$/.test(target.text);
      redirects.push({
        operator: piece.operator,
        input: piece.input,
        output: piece.output,
        hereString: false,
        hereDoc: false,
        target,
        fdDup,
        fd: piece.fd,
      });
    }
    return { words, redirects, hasCommandWord };
  } catch (error) {
    if (error instanceof ShellExpansionOverflow) return null;
    return null;
  }
}

/** Expand a single raw word using the same lossless semantics as segments. */
export function expandShellWord(
  raw: string,
  options: PathExpansionOptions,
  assignmentWord = false,
): ShellWord | null {
  try {
    const budget = options.budget ?? newShellBudget();
    const result = expandShellRawWord(raw, options, budget, {
      assignmentWord,
      stringMode: true,
    });
    if (result.kind !== "word") return null;
    if (assignmentWord) return result.word;
    const words = expandShellWordPathnames(result.word, options, budget);
    return words?.length === 1 ? words[0] : null;
  } catch {
    return null;
  }
}
