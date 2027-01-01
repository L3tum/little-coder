/**
 * Shared `find` `-exec` parser (the single source of truth for what a find
 * command actually RUNS and which destructive verbs it carries).
 *
 * WHY this exists: `find` is allow-listed as a read-only search prefix, but
 * its `-exec`/`-execdir`/`-ok`/`-okdir` verbs hand an ARBITRARY inner command
 * to every matched file. Historically both the permission-gate and the
 * security layer failed closed on ANY of those verbs — so `find … -exec grep
 * … {} ;` (inner plainly safe) was asked about every time, even with
 * dangerous commands allowed. The fix in both layers is to inspect the INNER
 * command and gate on ITS danger, exactly like the command would be gated on
 * its own. Both layers must agree, and `_shared/` leaves must not import from
 * an extension, so the parser lives here (dependency-free, no node imports).
 *
 * It is a PARSER, not a policy: it reports the verbs and the reconstructed
 * inner command strings; each caller decides danger with its OWN classifier
 * (the gate runs its full prefix/boundary/policy walk; security checks the
 * inner against its destructive-pattern net). It performs no workspace/path
 * checks and never throws on ordinary input.
 */

export type FindExecVerb = "-exec" | "-execdir" | "-ok" | "-okdir";

/** Destructive verbs that act with NO inner command: they delete or write a
 *  named file/report directly, so they are dangerous on their own. */
const DESTRUCTIVE_VERBS = new Set(["-delete", "-fprint", "-fprintf", "-fls"]);
const EXEC_VERBS = new Set<FindExecVerb>([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
]);
/** Stand-in for find's escaped `\;` terminator. The shared bash scanner
 *  deliberately treats an escaped `;` as dangerous for EVERY command (an
 *  anti-separator-smuggling guard), so the gate can't even see a legitimate
 *  `find … -exec … \;`. The gate therefore replaces a lone well-formed find's
 *  outside-quote `\;` terminators with this token BEFORE the operator scan —
 *  it contains no shell metacharacters, so the scan yields a single find
 *  segment — and the parser here recognizes it as the exec terminator. It is
 *  substituted back to `\;` before anything reaches the user. */
export const FIND_EXEC_SENTINEL = "\u0001find-exec-end\u0001";

/** find's own -exec argument terminator vocabulary (the shell may already
 *  have eaten a bare trailing `;`, and `\;`/`\+` are escaped forms). The
 *  walkers use isExecTerminator below because `+` is contextual: it ends an
 *  exec clause only in the real `{} +` position. */
export const EXEC_TERMINATORS = new Set([
  ";",
  "+",
  "\\;",
  "\\+",
  FIND_EXEC_SENTINEL,
]);

/** Whether a token ends the current find -exec clause. Semicolon forms keep
 *  their historical unconditional behavior. A plus form terminates only
 *  immediately after find's `{}` placeholder; elsewhere it is inner-command
 *  data (including an early `+` before `{}`). The sentinel represents the
 *  gate's escaped-semicolon form and therefore retains semicolon behavior. */
export function isExecTerminator(
  token: string,
  previousToken?: string,
): boolean {
  if (token === ";" || token === "\\;" || token === FIND_EXEC_SENTINEL)
    return true;
  return previousToken === "{}" && (token === "+" || token === "\\+");
}

/** A token can be a plain string or an already-expanded shell word.  The
 *  object form lets callers retain ShellWord metadata while sharing this
 *  dependency-free parser. */
export type FindToken = string | { readonly text: string };

function findTokenText(token: FindToken): string {
  return typeof token === "string" ? token : token.text;
}

export interface FindExec<T extends FindToken = string> {
  verb: FindExecVerb;
  /** The inner command WITHOUT the trailing `;`/`+` terminator.  Horizontal
   *  runs between tokens are normalized, but newlines are retained so awk
   *  comments cannot hide later code; whitespace inside a token (notably an
   *  awk program) is never normalized away.  Empty when the verb has no
   *  following command. */
  inner: string;
  /** Original token objects for the inner command when the caller supplied
   *  expanded words.  In particular, do not reconstruct a nested command
   *  from `inner` when these are available: quoted word boundaries and
   *  ShellWord metadata are significant. */
  innerWords?: T[];
}

export interface FindAnalysis<T extends FindToken = string> {
  /** True when the first word is `find` (bare or a path like /usr/bin/find). */
  isFind: boolean;
  /** Destructive non-exec verbs present (`-delete`, `-fprint*`, `-fls`). */
  destructive: string[];
  /** Every `-exec`/`-execdir`/`-ok`/`-okdir` clause and its inner command. */
  execs: FindExec<T>[];
}

function emptyFindAnalysis<T extends FindToken>(): FindAnalysis<T> {
  return { isFind: false, destructive: [], execs: [] };
}

interface LexedFindWord {
  text: string;
  /** Exact unquoted whitespace preceding this token. */
  before: string;
}

/** Tokenize the segment without discarding quoted whitespace.  The bash
 *  scanner has already removed shell comments, so `#` is deliberately left
 *  alone here: in particular it can be the start of an awk comment after
 *  quote removal. */
function lexFindWords(segment: string): LexedFindWord[] {
  const words: LexedFindWord[] = [];
  let text = "";
  let before = "";
  let pendingWhitespace = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const beginWord = () => {
    if (!started) {
      before = pendingWhitespace;
      pendingWhitespace = "";
    }
    started = true;
  };
  const flushWord = () => {
    if (!started) return;
    words.push({ text, before });
    text = "";
    before = "";
    started = false;
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      // A backslash-newline is a shell continuation, not a word separator.
      if (ch !== "\n") {
        beginWord();
        text += ch;
      }
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else text += ch;
      started = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      beginWord();
      quote = ch;
      continue;
    }
    // ANSI-C and locale quotes remove the dollar sign, just as the shell
    // word inspector does.  Keep their contents as one token.
    if (ch === "$" && (segment[i + 1] === "'" || segment[i + 1] === '"')) {
      beginWord();
      quote = segment[i + 1] as "'" | '"';
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      pendingWhitespace += ch;
      continue;
    }
    beginWord();
    text += ch;
  }
  if (escaped) {
    beginWord();
    text += "\\";
  }
  flushWord();
  return words;
}

// Predicates which consume a value.  This is intentionally structural: a
// value such as '-exec' or '-printf' is data, even when it starts with a
// dash.  The policy walker imports this same closed vocabulary and fails
// closed on unknown verbs.
export const FIND_VALUE_VERBS = new Set([
  "-name",
  "-iname",
  "-lname",
  "-ilname",
  "-path",
  "-ipath",
  "-regex",
  "-iregex",
  "-wholename",
  "-iwholename",
  "-perm",
  "-size",
  "-user",
  "-group",
  "-uid",
  "-gid",
  "-links",
  "-inum",
  "-maxdepth",
  "-mindepth",
  "-atime",
  "-mtime",
  "-ctime",
  "-type",
  "-xtype",
  "-fstype",
  "-printf",
  "-regextype",
  "-newermt",
  "-newerct",
  "-newerbt",
  "-newerat",
  "-newer",
  "-anewer",
  "-cnewer",
  "-samefile",
]);

function analyzeFindTokens<T extends FindToken>(
  tokens: readonly T[],
  separators?: readonly string[],
  retainWords = false,
): FindAnalysis<T> {
  if (tokens.length === 0 || commandName(findTokenText(tokens[0])) !== "find")
    return emptyFindAnalysis<T>();

  const destructive: string[] = [];
  const execs: FindExec<T>[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const t = findTokenText(token);
    if (!t.startsWith("-") || t.length <= 1) continue;
    if (EXEC_VERBS.has(t as FindExecVerb)) {
      let j = i + 1;
      let previous: string | undefined;
      for (; j < tokens.length; j++) {
        const word = findTokenText(tokens[j]);
        if (isExecTerminator(word, previous)) break;
        previous = word;
      }
      const innerWords = tokens.slice(i + 1, j);
      // For token-object callers, separators are synthetic single spaces;
      // newlines already present inside a ShellWord remain in its text.
      // For raw segments, lexFindWords supplies the original separators.
      const inner = innerWords
        .map((word, index) => {
          const text = findTokenText(word);
          if (index === 0) return text;
          const tokenIndex = i + 1 + index;
          const separator = separators?.[tokenIndex];
          // Horizontal runs have always been normalized by this parser.
          // Newlines are different: an awk comment ends at one, so retain
          // the original separator instead of hiding the next line's code.
          const between =
            separator !== undefined && separator.includes("\n")
              ? separator
              : " ";
          return `${between}${text}`;
        })
        .join("");
      const exec: FindExec<T> = {
        verb: t as FindExecVerb,
        inner,
      };
      // Keep the legacy string-only result shape unchanged.  Expanded-token
      // callers opt into the lossless metadata they need for recursion.
      if (retainWords) exec.innerWords = [...innerWords];
      execs.push(exec);
      i = j;
      continue;
    }
    if (DESTRUCTIVE_VERBS.has(t)) {
      destructive.push(t);
      // Report verbs consume their output argument(s); do not reinterpret a
      // dash-prefixed report name as another find verb.
      if (t === "-fprintf") i += 2;
      else if (t !== "-delete") i += 1;
      continue;
    }
    if (FIND_VALUE_VERBS.has(t)) {
      i++;
      continue;
    }
    // Boolean predicates and path operands need no special handling here.
    // Unknown verbs are rejected by the policy's find walker, which fails
    // closed rather than guessing their arity.
  }
  return { isFind: true, destructive, execs };
}

/** The command name, stripped of a directory path (`/usr/bin/find` → `find`). */
function commandName(firstWord: string | undefined): string {
  if (!firstWord) return "";
  const slash = firstWord.lastIndexOf("/");
  return slash >= 0 ? firstWord.slice(slash + 1) : firstWord;
}

/**
 * Analyze ONE find segment (already split from any `&&`/`;`/`|` chain by the
 * caller's bash scanner).  With no `words` argument, a small shell lexer
 * retains quoted whitespace and newline separators.  Callers which
 * already expanded a segment should pass its words: those tokens are
 * authoritative and retain ShellWord metadata for nested inspection.
 * A non-find segment yields `{ isFind: false, … }`.
 */
export function analyzeFindSegment<T extends FindToken = string>(
  segment: string,
  words?: readonly T[],
): FindAnalysis<T> {
  if (words) return analyzeFindTokens(words, undefined, true);
  const lexed = lexFindWords(segment ?? "");
  return analyzeFindTokens(
    lexed.map((word) => word.text) as unknown as T[],
    lexed.map((word) => word.before),
  );
}
