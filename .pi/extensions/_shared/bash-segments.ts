// Quote-aware top-level bash segment scanner — the ONE implementation of
// "which segments does a compound command have" for the whole extension
// stack.
//
// Moved VERBATIM out of the permission-gate extension, which still re-
// exports `scanBashSegments` / `scanBashSegmentsDetailed` /
// `BashSegmentScan` for its existing importers/tests. The move removes the
// security → permission-gate `index.ts` edge: the security layer walks
// prefix policies PER SEGMENT with the strictest-wins rule, so it must
// never disagree with the gate about segmentation (one implementation,
// both consumers; the direction is gate/security → this leaf, never up —
// see the ARCHITECTURE note in the block below).
//
// SECURITY-CRITICAL parser: the differential suite
// (.pi/extensions/permission-gate/expansion-differential.test.ts) compares
// this scanner's segmentation against real `bash` expansions on every
// change. Do not "tidy" the logic or its whitespace.
//
// Pure scanner: every symbol is a standalone function over its arguments
// (all scanner state lives in call-local closures). No module-scope
// mutable state, so per-importer jiti copies are behaviorally identical —
// no globalThis side-table needed (see the jiti rule in
// _shared/subprocess.ts).

/**
 * Detailed result of scanning a bash command for shell control operators.
 * - `segments`: the command split on top-level `;`, `&&`, `||`, `|`, and
 *   unquoted newlines (blank lines skipped)
 * - `forbidden`: a disallowed shell operator appeared outside quotes
 * - `malformed`: a segment would be empty (e.g. `ls |`) or nothing is left
 *   to run (empty input / only blank lines)
 */
export type BashSegmentSeparator = ";" | "&&" | "||" | "|" | "\n" | null;

export type BashSegmentScan =
  | {
      kind: "segments";
      segments: string[];
      /** Original, quote/escape-preserving segment text (metadata mode). */
      rawSegments?: string[];
      /** Separator following each segment, aligned with `segments`. */
      separators?: BashSegmentSeparator[];
      /** Expanding heredoc lines containing unmodelled parameter mutations. */
      heredocMutations?: string[];
    }
  | { kind: "forbidden"; operator: string }
  | { kind: "malformed" };

/**
 * Operator name to report when a `$` expansion at `text[i]` is forbidden:
 * `$(` (command substitution), `${` (an unbalanced braced form), or a
 * bare `$` fallback.
 */
function dollarOperatorName(text: string, i: number): string {
  if (text[i + 1] === "(") return "$(";
  if (text[i + 1] === "{") return "${";
  return "$";
}

/**
 * Scan a single-quoted span starting at the opening quote: everything
 * inside is literal — bash performs NO expansion in single quotes. Used
 * for quoted spans inside `${...}` words and `$((...))` expressions.
 * Returns the index just past the closing quote, or null when unterminated
 * or (in a no-newline context) spanning a newline.
 */
function scanSingleQuotedSpan(
  text: string,
  start: number,
  allowNewlines: boolean,
): number | null {
  const end = text.length;
  for (let j = start + 1; j < end; j++) {
    const c = text[j];
    if (c === "'") return j + 1;
    if (c === "\n" && !allowNewlines) return null;
  }
  return null;
}

/**
 * Scan a double-quoted span starting at the opening quote, as it appears
 * INSIDE a `${...}` word or `$((...))` expression (bash performs
 * expansion in such spans: `$(...)` there executes). `$` must form a
 * clean expansion, a backtick is forbidden, `\\` escapes the next
 * character (inert). Returns the index just past the closing quote, or
 * null when unterminated or when it performs command substitution.
 */
function scanInnerDoubleQuotedSpan(
  text: string,
  start: number,
  allowNewlines: boolean,
): number | null {
  const end = text.length;
  for (let j = start + 1; j < end; j++) {
    const c = text[j];
    if (c === '"') return j + 1;
    if (c === "`") return null;
    if (c === "$") {
      const e = scanDollarExpansion(text, j, allowNewlines, true); // inside " spans, ' is literal
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "\\") {
      if (j + 1 >= end) return null;
      j += 1; // skip the escaped character as inert
      continue;
    }
    if (c === "\n" && !allowNewlines) return null;
  }
  return null;
}

/**
 * Scan `$(( ... ))` arithmetic starting at the `$`. Bash performs
 * expansion inside arithmetic — variable references, and command
 * substitution in both bare (`$(( $(cmd) ))`) and quoted (`$(( "$(cmd)" ))`)
 * form — so the expression is walked with the same rules: `$` must form
 * a clean expansion, a backtick is forbidden, quoted spans are scanned,
 * parentheses must balance, and a raw backslash is not modeled (flagged).
 * Returns the index just past the closing `))`, or null.
 */
function scanArithmetic(
  text: string,
  start: number,
  allowNewlines: boolean,
  inDoubleQuotes: boolean,
): number | null {
  const end = text.length;
  let depth = 1;
  for (let j = start + 3; j < end; j++) {
    const c = text[j];
    if (c === "$") {
      const e = scanDollarExpansion(text, j, allowNewlines, inDoubleQuotes);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return j + 1;
    } else if (c === "`") return null;
    else if (c === '"') {
      const e = scanInnerDoubleQuotedSpan(text, j, allowNewlines);
      if (e === null) return null;
      j = e - 1;
      continue;
    } else if (c === "\\") return null;
    else if (c === "\n" && !allowNewlines) return null;
    // A `'` is an ORDINARY character here: single quotes have NO quoting
    // effect in an arithmetic expression (verified: `$(( 'a$(cmd)' ))`
    // executes `cmd`), so its content is still walked by the loop.
  }
  return null; // unbalanced
}

/**
 * Scan `${ ... }` parameter expansion starting at the `$`. Bash performs
 * expansion in every position inside the braces — the `:-`/`:=`/`:+`/`:?`
 * word, the `#`/`%` pattern, the `/` pattern and replacement, the
 * `:offset:length` operands (arithmetic context), the `[ ]` array
 * subscript (arithmetic context) — and quoted spans may appear, so the
 * interior is walked with the same rules: `$` must form a clean
 * expansion (recursively), a backtick is forbidden, quoted spans are
 * scanned, `\\` escapes the next character, and braces must balance (a
 * bare `{` in a word only makes the scan strictly wider, never narrower
 * than bash's own first-`}` close, so no text bash would expand is left
 * unchecked).
 *
 * Quote context matters (verified against bash): when the expansion sits
 * inside a double-quoted span or a heredoc body (double-quote expansion
 * semantics), a `'` in the interior is an ORDINARY character — its
 * content is still walked (a backtick or `$(…)` inside it executes) —
 * while a `"` span is a real quoted span. In a BARE word a `'` span is a
 * real single-quoted span (literal content, expansion inhibited) and a
 * `"` span a real double-quoted span.
 */
function scanBraced(
  text: string,
  start: number,
  allowNewlines: boolean,
  inDoubleQuotes: boolean,
): number | null {
  const end = text.length;
  let depth = 1;
  for (let j = start + 2; j < end; j++) {
    const c = text[j];
    if (c === "$") {
      const e = scanDollarExpansion(text, j, allowNewlines, inDoubleQuotes);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "'" && !inDoubleQuotes) {
      const e = scanSingleQuotedSpan(text, j, allowNewlines);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === '"') {
      const e = scanInnerDoubleQuotedSpan(text, j, allowNewlines);
      if (e === null) return null;
      j = e - 1;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return j + 1;
    } else if (c === "`") return null;
    else if (c === "\\") {
      if (j + 1 >= end) return null;
      j += 1; // skip the escaped character as inert
      continue;
    } else if (c === "\n" && !allowNewlines) return null;
  }
  return null; // unbalanced
}

/**
 * Scan the `$` expansion starting at `start` (text[start] === "$"), in a
 * context where bash performs expansion (a bare word, a double-quoted
 * span, a `${...}` interior, a `$((...))` expression). Returns the index
 * just past the expansion, or null when the form performs command
 * substitution (`$(...)` or a backtick) or is unbalanced — the caller
 * flags null as forbidden. `allowNewlines` is true when the surrounding
 * context is a double-quoted span or a heredoc body line (where a
 * multi-line `${...}`/`$((...))` is legal bash); false elsewhere.
 *
 *   $NAME / $DIGIT / $SINGLE  variable or special parameter — inert
 *   $ (nothing after)         literal in bash — inert
 *   ${ ... }                  walked by scanBraced
 *   $(( ... ))                walked by scanArithmetic
 *   $( ... )                  command substitution — null
 *
 * `allowNewlines` is true when the surrounding context is a double-quoted
 * span or a heredoc body line (a multi-line form is legal bash there).
 * `inDoubleQuotes` is true when the form sits inside a double-quoted span
 * or a heredoc body (double-quote expansion semantics: a `'` inside a
 * `${...}` word is an ordinary character, not a quote). Call sites:
 * main double-quoted branch (true, true), bare word (false, false),
 * heredoc body line (false, true).
 */
/** Whether an arithmetic expansion can assign or increment a variable. */
export function bashArithmeticMayMutate(text: string): boolean {
  let start = -1;
  for (const marker of ["$((", "$["]) {
    const index = text.indexOf(marker);
    if (index >= 0 && (start < 0 || index < start)) start = index;
  }
  return (
    start >= 0 &&
    /(?<![=!<>])=(?!=)|(?<=<<|>>)=(?!=)|\+\+|--/.test(text.slice(start))
  );
}

function scanDollarExpansion(
  text: string,
  start: number,
  allowNewlines: boolean,
  inDoubleQuotes: boolean,
): number | null {
  const next = text[start + 1];
  if (next === "(") {
    if (text[start + 2] === "(")
      return scanArithmetic(text, start, allowNewlines, inDoubleQuotes);
    return null; // $(...)
  }
  if (next === "{")
    return scanBraced(text, start, allowNewlines, inDoubleQuotes);
  if (next !== undefined && /[A-Za-z0-9_]/.test(next)) {
    let j = start + 1;
    while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
    return j;
  }
  return start + 1; // special parameter ($? $! $# $@ $* $- $_) or bare $ — the
  // following character, if any, is scanned by the caller as ordinary content
}

/**
 * Scan a command for top-level `;`, `&&`, `||`, `|`, and newline separators
 * that appear OUTSIDE quoted strings, so `grep -E "a|b" file`,
 * `grep 'a&&b' file`, `grep foo | head -20`, `git status; git diff`, and
 * multi-line commands are all understood correctly.
 *
 * `;`, `||`, and newlines are treated like `&&`: each listed segment runs
 * only if listed, and every segment is still checked against the safe
 * prefix list, so `git status; git diff` and
 * `cargo clippy 2>&1 | grep -i supply || echo none` are as safe as the
 * equivalent `&&`/`|` chains. An unquoted newline is bash's command
 * terminator, so multi-line commands are checked line-by-line; blank lines
 * (trailing newlines, empty lines between commands) run nothing and are
 * skipped rather than flagged malformed. A `;`/`&&`/`||`/`|` immediately
 * followed by a newline is still malformed (a dangling separator, as in
 * `ls &&\n` — bash rejects it too).
 *
 * Newlines inside quotes are literal argument content, so multi-line
 * strings such as `git commit -m "subject\n\nbody"` stay a single safe
 * segment. `\r` is an ordinary character everywhere (bash does not treat
 * CR as a metacharacter), so CRLF input trims away cleanly.
 *
 * Forbidden outside quotes: bare `&` (backgrounding), backtick — and a
 * `$` that performs COMMAND substitution. Variable expansion itself is
 * understood (see scanDollarExpansion): `$VAR`, `${parameter…}` (every
 * operator form) and `$((…))` arithmetic are allowed in bare and
 * double-quoted position — and in expanding heredoc bodies — provided
 * they contain no `$(…)`/backtick anywhere they would expand (words,
 * patterns, replacements, offsets, subscripts, arithmetic expressions
 * and the strings inside them); unbalanced forms are flagged so their
 * tail cannot be re-read as inert data. Inside double quotes `\$`,
 * `` \` ``, `\\`, `\"` are inert escapes. Characters inside single
 * quotes are always literal.
 *
 * Redirections and heredocs are understood natively (instead of being
 * blanket-forbidden `<`/`>`):
 * - `<<<word` here-strings: the operand is parsed with the ordinary
 *   rules (its `$`/backtick hazards are caught by the expansion check).
 * - `<<DELIM` / `<<-DELIM` heredocs with a literal delimiter (a bare
 *   word, or a quoted one containing no `$`/backtick; whitespace between
 *   the operator and the word is allowed — `cat << EOF`). The body — from
 *   the next line to the line matching DELIM — is consumed as data and
 *   never parsed as commands. With an UNQUOTED delimiter bash expands the
 *   body with double-quote semantics (single quotes do NOT inhibit
 *   `$()`/backtick), so it is walked with the expansion check: `$VAR`,
 *   clean `${...}` and clean `$((...))` are allowed, `$(...)`/backtick
 *   are not, and a backslash escapes the next character.
 *   Delimiter words containing `\` (bash strips escapes: `<<\EOF` is
 *   delimiter `EOF`) or starting with `~` (bash expands it) are flagged
 *   malformed — the scanner matches delimiters literally and cannot model
 *   those transformations. A non-interactive shell (how these commands
 *   actually run) terminates an unterminated heredoc with end-of-input, so
 *   a body running to EOF is valid.
 * - Input redirects `<word`, `N<word`, `<&N`, `<&-`: any literal word —
 *   reading a file never creates or modifies one.
 * - Output redirects `>`, `>>`, `>|`, `&>`, `N>`, and `>&word` (bash's
 *   all-streams file form, with or without a space): allowed only to
 *   `/dev/null` (cannot create or modify a file) or a path under `/tmp/`
 *   (session scratch space), or an fd dup/close (`&N`, `&-`, e.g. `2>&1`).
 *   On the input side, `<&word` with a non-digit word is a bash error
 *   ("ambiguous redirect"), so it is flagged malformed.
 */
export function scanBashSegmentsDetailed(
  command: string,
  includeMetadata = false,
): BashSegmentScan {
  const segments: string[] = [];
  const rawSegments: string[] = [];
  const separators: BashSegmentSeparator[] = [];
  const heredocMutations: string[] = [];
  let rawStart = 0;
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const n = command.length;

  const isOuterMeta = (ch: string) =>
    ch === ";" ||
    ch === "&" ||
    ch === "`" ||
    ch === "$" ||
    ch === "<" ||
    ch === ">";

  // True when the previous separator was a `;`/`&&`/`||`/`|` (an empty
  // segment left dangling by it is malformed) rather than a newline (a
  // blank line runs nothing and is simply skipped).
  let trailingSep = false;

  // A digit run immediately before a `<`/`>` operator, separated from the
  // previous word by whitespace, is the redirection's fd number, NOT an
  // argument (bash: `42>f` redirects fd 42; `a2>f` is the argument `a2`
  // plus an fd-less redirect). Drop it from the segment text so the
  // allowlist/diagnostic matchers see the plain command — `npx tsc
  // --noEmit 2>/dev/null` must match exactly like `npx tsc --noEmit`.
  const stripFdNumber = (s: string) => s.replace(/(^|[ \t])[0-9]+$/, "$1");

  // Set when a `#`-comment was skipped on the line that is about to end,
  // so the newline handler knows the line ended with (inert) content and
  // a preceding `;`/`&&`/`||`/`|` is NOT dangling — bash treats `ls && # c`
  // followed by the next line as valid.
  let lineComment = false;

  const recordRawSegment = (end: number, separator: BashSegmentSeparator) => {
    rawSegments.push(command.slice(rawStart, end));
    separators.push(separator);
  };
  const flush = (
    end: number,
    separator: Exclude<BashSegmentSeparator, null>,
  ) => {
    segments.push(current);
    recordRawSegment(end, separator);
    current = "";
    rawStart = end + separator.length;
  };

  // Heredoc operators (`<<DELIM` / `<<-DELIM`) are recognized inline; the
  // BODY — from the next line to the line matching DELIM — is consumed in
  // one go when the heredoc-starting line ends (an unquoted newline). A
  // body started by a QUOTED delimiter is pure data (bash performs no
  // expansion in it); a body started by an UNQUOTED delimiter is expanded
  // by bash as if the text were in double quotes — single quotes are
  // ordinary characters there and do NOT inhibit `$()`/backtick — so the
  // body is checked for any UNESCAPED `$` or backtick (only `\$`, `` \` ``,
  // `\\` and backslash-newline are inert). A non-interactive shell
  // (bash -c — how this gate's commands run) terminates an unterminated
  // heredoc with end-of-input, so a body running to EOF is valid, not an
  // error. When one line starts several heredocs (`cat <<A <<B`), their
  // bodies are consumed in order, each up to its own delimiter (bash
  // consumes every body from the input; the LAST one to the same fd is
  // the one actually bound to it).
  type PendingHeredoc = {
    delimiter: string;
    stripTabs: boolean;
    expands: boolean;
  };
  const pendingHeredocs: PendingHeredoc[] = [];
  // Consumed entries stay in place; advancing this cursor avoids the
  // quadratic copying performed by Array.shift(). The array is reset before
  // a later heredoc group so its memory stays bounded by the active group.
  let pendingHeredocCursor = 0;

  // True when the line ends with an UNESCAPED backslash — an odd number
  // of trailing backslashes. In an EXPANDING heredoc body (unquoted
  // delimiter) bash removes such a backslash + newline and joins the line
  // with the next physical line BEFORE comparing it to the delimiter.
  const unescapedTrailingBackslash = (s: string): boolean => {
    let count = 0;
    while (count < s.length && s[s.length - 1 - count] === "\\") count += 1;
    return count % 2 === 1;
  };

  const consumeHeredocBodies = (
    start: number,
  ):
    | {
        kind: "ok";
        end: number;
      }
    | { kind: "forbidden"; operator: string } => {
    let p = start;
    while (pendingHeredocCursor < pendingHeredocs.length) {
      const hd = pendingHeredocs[pendingHeredocCursor];
      for (;;) {
        if (p >= n) {
          // End-of-input before the delimiter: bash -c treats EOF as the
          // delimiter (warning only) — the remainder was the body.
          pendingHeredocCursor += 1;
          return { kind: "ok", end: n };
        }
        // Assemble the LOGICAL line before the delimiter comparison. An
        // expanding body (unquoted delimiter) has bash strip unescaped
        // backslash + newline continuations first: a line ending in an
        // odd number of backslashes joins with the next physical line
        // (backslash + newline removed), and the JOINED line is what bash
        // compares to the delimiter. A physical-line comparison would miss
        // `EO\` + `F` joining to `EOF` and would treat the commands after
        // bash's (earlier) terminator as inert body data. A quoted
        // delimiter's body is verbatim data — no continuations there.
        // `<<-` strips the leading tabs of the LOGICAL line — after the
        // joins, exactly as bash does (verified: tabs on a continuation
        // line survive the join; only the first physical line's leading
        // tabs are stripped).
        let eol = command.indexOf("\n", p);
        let line = command.slice(p, eol === -1 ? n : eol);
        if (hd.expands) {
          while (unescapedTrailingBackslash(line)) {
            if (eol === -1 || eol + 1 >= n) break; // continuation at end of input: the body simply ends
            const nextEol = command.indexOf("\n", eol + 1);
            const nextEnd = nextEol === -1 ? n : nextEol;
            line = line.slice(0, -1) + command.slice(eol + 1, nextEnd);
            eol = nextEol;
          }
        }
        if (hd.stripTabs) line = line.replace(/^\t+/, "");
        if (line === hd.delimiter) {
          pendingHeredocCursor += 1;
          p = eol === -1 ? n : eol + 1;
          break; // on to the next pending heredoc's body
        }
        if (hd.expands) {
          if (
            /\$\{[!#@*]?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?::=|\+?=)/.test(
              line,
            ) ||
            /\[[^\]]*(?:=|\+\+|--)[^\]]*\]/.test(line) ||
            bashArithmeticMayMutate(line)
          )
            heredocMutations.push(line);
          // Unquoted-delimiter body: bash expands it with double-quote
          // semantics — single quotes are plain characters and do NOT
          // inhibit command substitution. A backslash escapes the next
          // character (inert); a `$` must form a clean expansion (see
          // scanDollarExpansion — `$VAR`/`${...}`/`$((...))` without
          // command substitution are inert, `$(` and backticks are not).
          // The logical (joined) line is checked as a whole: removing a
          // continuation backslash + newline un-escapes nothing that
          // follows, so this is equivalent to checking each physical
          // line separately.
          let k = 0;
          while (k < line.length) {
            const c2 = line[k];
            if (c2 === "\\") {
              k += 2;
              continue;
            }
            if (c2 === "$") {
              const end = scanDollarExpansion(line, k, false, true);
              if (end === null)
                return {
                  kind: "forbidden",
                  operator: dollarOperatorName(line, k),
                };
              k = end;
              continue;
            }
            if (c2 === "`") return { kind: "forbidden", operator: c2 };
            k += 1;
          }
        }
        p = eol === -1 ? n : eol + 1;
      }
    }
    return { kind: "ok", end: p };
  };

  // A redirect target word ends at whitespace, a newline, end of input,
  // or any shell metacharacter (which the main loop re-interprets).
  const isRedirectWordEnd = (ch: string | undefined) =>
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "<" ||
    ch === ">" ||
    ch === "$" ||
    ch === "`" ||
    ch === "'" ||
    ch === '"';

  // An OUTPUT redirection target is safe when it cannot create or modify a
  // file outside scratch space: /dev/null (discards the data) or a path
  // under /tmp/ (the session scratch directory). Anything else — including
  // a relative path, /tmp itself (a directory), a /tmpx prefix trick, or a
  // `..` path segment (`/tmp/..` resolves lexically outside scratch) — is
  // forbidden. Note the check is lexical: a symlink already under /tmp
  // could still point elsewhere (accepted — same exposure as any /tmp
  // scratch write the user grants).
  const isSafeOutputTarget = (target: string) =>
    target === "/dev/null" ||
    (target.startsWith("/tmp/") && !target.split("/").includes(".."));

  // Parse a redirection target starting at `start` (the index just after
  // the `<`/`>`/`&>` character). The target is `&N`/`&-` (dup from / close
  // an existing fd — no file involved) or a literal word (bare, or quoted
  // and checked with the ordinary quote rules). Input redirections
  // (`allowAnyTarget`) accept any literal word — reading a file never
  // creates or modifies one; output targets must be safe output targets
  // (isSafeOutputTarget: /dev/null or under /tmp/). Returns
  // the last consumed index (inclusive): the caller's `i = end` plus the
  // loop increment resumes right after the target.
  const parseRedirectTarget = (
    start: number,
    allowAnyTarget: boolean,
  ):
    | { kind: "ok"; end: number }
    | { kind: "forbidden" }
    | { kind: "malformed" } => {
    // Parse a literal target word (bare, or quoted and checked with the
    // ordinary quote rules) starting at w0 (leading whitespace allowed);
    // returns the last consumed index (inclusive).
    const parseWord = (
      w0: number,
    ):
      | { kind: "ok"; end: number }
      | { kind: "forbidden" }
      | { kind: "malformed" } => {
      let j = w0;
      while (command[j] === " " || command[j] === "\t") j++;
      if (j >= n || command[j] === "\n") return { kind: "malformed" };
      const q = command[j];
      if (q === "'" || q === '"') {
        let k = j + 1;
        let closed = false;
        while (k < n) {
          const c2 = command[k];
          if (c2 === "\n") break;
          if (q === '"' && (c2 === "`" || c2 === "$"))
            return { kind: "forbidden" };
          if (c2 === q) {
            closed = true;
            break;
          }
          k++;
        }
        if (!closed) return { kind: "malformed" };
        if (allowAnyTarget) {
          // The remainder of the (possibly mixed) word is just a filename.
          let m = k + 1;
          while (m < n && !isRedirectWordEnd(command[m])) m++;
          return { kind: "ok", end: m - 1 };
        }
        if (!isSafeOutputTarget(command.slice(j + 1, k)))
          return { kind: "forbidden" };
        // A quoted output target must be the whole word.
        if (!isRedirectWordEnd(command[k + 1])) return { kind: "forbidden" };
        return { kind: "ok", end: k };
      }
      let k2 = j;
      while (k2 < n && !isRedirectWordEnd(command[k2])) k2++;
      // An unquoted `(` starts a PROCESS SUBSTITUTION (`<(cmd)` / `>(cmd)`)
      // and runs `cmd` — it is never a literal filename in a redirect
      // target position (a real `(` filename must be quoted).
      if (command[j] === "(") return { kind: "forbidden" };
      // bash expands the WHOLE redirect-target word, so a lexical check of
      // the pre-expansion literal cannot bound the post-expansion path:
      // `> /tmp/${X:-../../etc/pwned}` writes outside scratch space. An
      // unquoted `$` directly continuing the bare word (the loop above
      // stops at `$`) is therefore forbidden for OUTPUT targets. Input
      // targets are read-only — `$` there is fine (the main loop still
      // scans the expansion itself, so `$(…)` is caught).
      if (!allowAnyTarget && command[k2] === "$") return { kind: "forbidden" };
      // A quote character directly continuing the bare word extends the
      // target with a quoted span (bash joins quote spans into the word
      // and strips the quotes: `2>/dev/null'x'` writes `/dev/nullx`,
      // verified) — the bare prefix alone is NOT the target. A backtick
      // continuation is caught downstream by the main loop's forbidden
      // check, and a `$` continuation by the check above.
      if (!allowAnyTarget && (command[k2] === "'" || command[k2] === '"'))
        return { kind: "forbidden" };
      if (!allowAnyTarget && !isSafeOutputTarget(command.slice(j, k2)))
        return { kind: "forbidden" };
      return { kind: "ok", end: k2 - 1 };
    };

    let j = start;
    while (command[j] === " " || command[j] === "\t") j++;
    if (j >= n || command[j] === "\n") return { kind: "malformed" };
    if (command[j] === "&") {
      const k = command[j + 1];
      // `&-` (close the fd) is safe for ANY continuation: bash consumes
      // `&-` as the close form and never creates a file (verified:
      // `>&-x` closes the streams and errors on write; no file created).
      if (k === "-") return { kind: "ok", end: j + 1 };
      if (k !== undefined && k >= "0" && k <= "9") {
        let m = j + 1;
        while (m < n && command[m] >= "0" && command[m] <= "9") m++;
        // The digits must be a COMPLETE bash word: bash treats a
        // continued word (`>&1_x`, `>&1$X`, `>&1"q"`, `>&1\\;`) as the
        // all-streams FILE form — verified against bash: it creates the
        // file `1_x` / `1hello` / `1q` / `1;` in the cwd. Only a true
        // word terminator (whitespace, newline, or a shell metacharacter)
        // makes `&N` an fd dup; anything else falls through to the file
        // form, where the /dev/null|/tmp target rule applies.
        const after = command[m];
        if (
          after === undefined ||
          after === " " ||
          after === "\t" ||
          after === "\n" ||
          after === ";" ||
          after === "&" ||
          after === "|" ||
          after === "<" ||
          after === ">" ||
          after === "(" ||
          after === ")"
        )
          return { kind: "ok", end: m - 1 };
        if (allowAnyTarget) return { kind: "malformed" };
        return parseWord(j + 1);
      }
      // A non-digit word after `&`: on the input side (`<&word`) bash
      // rejects it ("ambiguous redirect" — nothing runs), while on the
      // output side (`>&word`, with or without a space) bash redirects
      // all streams to the file — the same target rules as `>` apply.
      if (allowAnyTarget) return { kind: "malformed" };
      return parseWord(j + 1);
    }
    return parseWord(j);
  };

  // Parse a HEREDOC delimiter word starting at j (right after `<<`/`<<-`)
  // with bash's word + quote-stripping rules: the word runs to the next
  // whitespace, newline, end of input, or shell metacharacter, and quoted
  // spans are stripped (any quoted span makes the whole delimiter literal,
  // so the body is not expanded). A trailing `\r` of a CRLF line is an
  // ordinary word character, so a CRLF heredoc-start line yields a
  // delimiter INCLUDING that `\r` (verified against bash — body lines must
  // then match it byte-for-byte, CR included).
  const parseHeredocDelimiter = (
    j: number,
  ):
    | { kind: "ok"; delimiter: string; end: number; expands: boolean }
    | { kind: "forbidden"; operator: string }
    | { kind: "malformed" } => {
    let k = j;
    let delimiter = "";
    let expands = true;
    let sawQuotedSpan = false;
    // bash applies word transformations to the UNQUOTED part of a
    // heredoc delimiter that this scanner does not model: a backslash
    // strips whatever follows, including ordinary characters (`<<\EOF`
    // → delimiter `EOF`, `<<A\B` → `AB`, verified against bash). A
    // leading `~` is NOT expanded in a here-word (`<<~x` → literal `~x`,
    // verified), but is flagged anyway — the scanner does not model
    // here-word word transformations, and both are exotic. Flagging
    // prevents any desync where bash would terminate the body earlier
    // than the literal-matching scanner, smuggling trailing commands
    // into "body data".
    let rawHadBackslash = false;
    let rawStartsTilde = false;
    while (k < n) {
      const c = command[k];
      if (c === "'") {
        const eol = command.indexOf("\n", k + 1);
        const close = command.indexOf("'", k + 1);
        if (close === -1 || (eol !== -1 && close > eol))
          return { kind: "malformed" };
        delimiter += command.slice(k + 1, close);
        expands = false;
        sawQuotedSpan = true;
        k = close + 1;
        continue;
      }
      if (c === '"') {
        let close = -1;
        for (let m = k + 1; m < n; m++) {
          const c2 = command[m];
          if (c2 === "\n") break;
          if (c2 === "`") return { kind: "forbidden", operator: c2 };
          // bash performs NO parameter expansion in a here-word (verified:
          // `<<"A$X"` → delimiter `A$X`; even a MATCHED `$(...)` inside the
          // span is inert — the delimiter is the literal text, and an
          // unmatched one is a parse error) — a bare `$` is an ordinary
          // character. `$(` is flagged anyway, symmetric with the
          // bare-word handling: the scanner does not track substitution
          // balance inside the span.
          if (c2 === "$" && command[m + 1] === "(")
            return { kind: "forbidden", operator: "$(" };
          // bash unescapes \\ (-> \) and \" (-> ") inside the span,
          // which this scanner does not model — the raw-slice delimiter
          // would then differ from bash's, desynchronizing body
          // termination. Flag it, symmetric with the bare-word handling.
          if (c2 === "\\") return { kind: "malformed" };
          if (c2 === '"') {
            close = m;
            break;
          }
        }
        if (close === -1) return { kind: "malformed" };
        delimiter += command.slice(k + 1, close);
        expands = false;
        sawQuotedSpan = true;
        k = close + 1;
        continue;
      }
      if (c === "$" && command[k + 1] !== "(") {
        // bash performs NO parameter expansion in the here-word (verified:
        // `<<A$X` → delimiter `A$X`, `<<$X` → `$X`, trailing `<<A$` → `A$`)
        // — a bare `$` is an ordinary delimiter character. `$(` is a
        // parse-time construct (unmatched → parse error; matched → literal
        // text) the scanner cannot soundly track — break and let the main
        // loop flag it.
        delimiter += c;
        k++;
        continue;
      }
      if (isRedirectWordEnd(c)) break;
      if (c === "\\") rawHadBackslash = true;
      if (c === "~" && delimiter === "" && !sawQuotedSpan)
        rawStartsTilde = true;
      delimiter += c;
      k++;
    }
    if (rawHadBackslash || rawStartsTilde) return { kind: "malformed" };
    // `<<` with nothing after it (not even an empty quoted span) is
    // malformed; `<<''` is a valid empty delimiter (body ends at the
    // first blank line).
    if (delimiter === "" && !sawQuotedSpan) return { kind: "malformed" };
    return { kind: "ok", delimiter, end: k - 1, expands };
  };

  for (let i = 0; i < n; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (quote === "'") {
        // Backslash is literal inside single quotes.
        current += ch;
        continue;
      }
      if (quote === '"') {
        // Inside double quotes a backslash is always inert: it either
        // escapes the next character ($, `, ", \\, newline — neutralized)
        // or is kept literally together with it (anything else) — no
        // command substitution can hide behind either, so both are plain
        // argument data. The escape is RESOLVED to what bash actually
        // passes (\$ -> $, \" -> " — does NOT close the quote, \\ -> \\) rather
        // than inlined verbatim, because downstream program inspection
        // (e.g. the awk overlay) must see the same text the command
        // receives: a verbatim \" desyncs the awk lexer's string tracking
        // and hides command pipes.
        const next = command[i + 1] ?? "";
        if (
          next === "$" ||
          next === '"' ||
          next === "\\" ||
          next === "`" ||
          next === "\n"
        )
          current += next;
        else current += ch + next; // backslash kept literally with next
        i += 1;
        continue;
      }
      // Escaped metacharacters outside quotes are still treated as dangerous
      // (e.g. `find . -exec rm {} \;` must not pass via a literal `;`).
      // (A backslash+newline is bash line continuation: the newline is not
      // in isOuterMeta, so it is consumed as a literal join — same effect.)
      const next = command[i + 1];
      if (next !== undefined && isOuterMeta(next))
        return { kind: "forbidden", operator: next };
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "`") {
        // Backtick command substitution executes its content.
        return { kind: "forbidden", operator: ch };
      } else if (ch === "$") {
        // `$` in double quotes expands: walk the form (see
        // scanDollarExpansion) and allow it only when it cannot perform
        // command substitution — `$VAR`, a clean `${...}`, and a clean
        // `$((...))` are inert, while `$(` (here or nested) and backticks
        // are not.
        const end = scanDollarExpansion(command, i, true, true);
        if (end === null)
          return {
            kind: "forbidden",
            operator: dollarOperatorName(command, i),
          };
        current += command.slice(i, end);
        i = end - 1;
      } else {
        // Newlines inside double quotes are literal (multi-line strings,
        // e.g. `git commit -m "subject\n\nbody"`) — appended like any other
        // argument character.
        current += ch;
      }
      continue;
    }
    // Outside quotes.
    // `#` at the START of a word begins a comment that runs to end of
    // line — the rest of the line is inert text (a `#` mid-word is a plain
    // character, e.g. `a#b`). Without this, an apostrophe inside a comment
    // (`echo hi # don't`) opens a single-quote state that swallows the
    // newline and the next line's commands into the current segment. The
    // comment simply ends the line: the `\n` handler (or the final flush
    // at EOF) closes the segment as usual.
    if (
      ch === "#" &&
      (i === 0 ||
        command[i - 1] === " " ||
        command[i - 1] === "\t" ||
        command[i - 1] === "\n" ||
        command[i - 1] === ";" ||
        command[i - 1] === "&" ||
        command[i - 1] === "|" ||
        command[i - 1] === "<" ||
        command[i - 1] === ">" ||
        command[i - 1] === "(" ||
        command[i - 1] === ")")
    ) {
      const eol = command.indexOf("\n", i);
      if (eol !== -1) lineComment = true;
      // Jump to just before the newline (or the end): the loop increment
      // lands on `\n`, which the normal separator handling below consumes.
      i = eol === -1 ? n - 1 : eol - 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$") {
      // Bare `$` expands in bash (word splitting/globbing of the VALUE
      // is inert for this gate — the value becomes an argument, exactly
      // as a literal word does): walk the form (see scanDollarExpansion).
      // An unbalanced form is flagged so its tail cannot be re-read as
      // inert data.
      const end = scanDollarExpansion(command, i, false, false);
      if (end === null)
        return { kind: "forbidden", operator: dollarOperatorName(command, i) };
      current += command.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        flush(i, "&&");
        trailingSep = true;
        i += 1;
        continue;
      }
      if (command[i + 1] === ">") {
        // `&>` / `&>>` — redirect all streams; safe only to /dev/null or /tmp/.
        let j = i + 2;
        if (command[j] === ">") j += 1;
        const r = parseRedirectTarget(j, false);
        if (r.kind === "forbidden") return { kind: "forbidden", operator: ">" };
        if (r.kind === "malformed") return { kind: "malformed" };
        i = r.end;
        continue;
      }
      // A bare `&` (backgrounding) falls through to the forbidden check
      // below.
    }
    if (ch === ";") {
      // `;` is a sequential separator, exactly like `&&`: every resulting
      // segment is still checked against the safe prefix list, so
      // `git status; git diff` is as safe as `git status && git diff`.
      // Trailing/doubled `;` yields an empty segment → "malformed".
      flush(i, ";");
      trailingSep = true;
      continue;
    }
    if (ch === "|") {
      // Both `|` (pipeline) and `||` (short-circuit) split segments; every
      // resulting segment is still checked against the safe prefix list.
      const separator = command[i + 1] === "|" ? "||" : "|";
      if (separator === "||") i += 1;
      flush(i - (separator === "||" ? 1 : 0), separator);
      trailingSep = true;
      continue;
    }
    if (ch === "\n") {
      if (pendingHeredocCursor < pendingHeredocs.length) {
        // This newline ends a heredoc-starting line: its command text
        // becomes a segment (already flushed if the line ended in
        // `;`/`&&`/`|` — `cat <<A;` is valid bash), and the heredoc
        // body/bodies begin on the next line(s).
        if (current.trim() !== "") {
          segments.push(current);
          recordRawSegment(i, "\n");
          current = "";
        }
        trailingSep = false;
        const consumed = consumeHeredocBodies(i + 1);
        if (consumed.kind === "forbidden")
          return { kind: "forbidden", operator: consumed.operator };
        rawStart = consumed.end;
        i = consumed.end - 1;
        continue;
      }
      // Unquoted newline = bash's command terminator: a sequential
      // separator like `;`, every line checked against the safe prefix
      // list. A blank line (nothing between this and the previous
      // separator) runs nothing → skip it rather than flag malformed,
      // UNLESS the previous separator was a `;`/`&&`/`||`/`|` (a dangling
      // separator before the line end, which bash also rejects).
      if (current.trim() === "") {
        if (trailingSep && !lineComment) return { kind: "malformed" };
      } else {
        segments.push(current);
        recordRawSegment(i, "\n");
      }
      current = "";
      rawStart = i + 1;
      trailingSep = false;
      lineComment = false;
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (ch === "<") {
        if (command[i + 1] === "<") {
          if (command[i + 2] === "<") {
            // `<<<word` here-string: skip the operator; the operand word
            // is parsed by the ordinary rules below (its `$`/backtick
            // hazards are caught by the existing checks). The third `<`
            // is at i+2, so i+2 + the loop increment resumes at i+3.
            i += 2;
            continue;
          }
          // `<<DELIM` / `<<-DELIM` heredoc: parse the delimiter word with
          // bash's word + quote-stripping rules; the body is consumed when
          // this line ends.
          let j = i + 2;
          let stripTabs = false;
          if (command[j] === "-") {
            stripTabs = true;
            j += 1;
          }
          // bash allows whitespace between the operator and the delimiter
          // word (`cat << EOF`, `cat <<- EOF`); a `-` after a space is a
          // literal first character, not the strip flag.
          while (command[j] === " " || command[j] === "\t") j++;
          const dw = parseHeredocDelimiter(j);
          if (dw.kind !== "ok") return dw;
          if (pendingHeredocCursor === pendingHeredocs.length) {
            pendingHeredocs.length = 0;
            pendingHeredocCursor = 0;
          }
          pendingHeredocs.push({
            delimiter: dw.delimiter,
            stripTabs,
            expands: dw.expands,
          });
          i = dw.end;
          continue;
        }
        // Plain `<` (or `N<`) — input redirection: the target is read,
        // never written, so any literal word is safe.
        current = stripFdNumber(current);
        const r = parseRedirectTarget(i + 1, true);
        if (r.kind === "forbidden") return { kind: "forbidden", operator: "<" };
        if (r.kind === "malformed") return { kind: "malformed" };
        i = r.end;
        continue;
      }
      // `>` / `>>` / `>|` (or `N>`) — output redirection: safe only when
      // the target is /dev/null or under /tmp/ (no file created outside
      // scratch space) or an fd dup/close.
      current = stripFdNumber(current);
      let j = i + 1;
      if (command[j] === ">" || command[j] === "|") j += 1;
      const r = parseRedirectTarget(j, false);
      if (r.kind === "forbidden") return { kind: "forbidden", operator: ">" };
      if (r.kind === "malformed") return { kind: "malformed" };
      i = r.end;
      continue;
    }
    if (isOuterMeta(ch)) return { kind: "forbidden", operator: ch };
    current += ch;
  }
  // Final segment: a dangling `;`/`&&`/`||`/`|` at end of input leaves a
  // real empty segment (→ malformed below); a trailing newline (or no
  // separator at all) does not — a trailing newline is just end-of-command.
  if (trailingSep || current.trim() !== "") {
    segments.push(current);
    recordRawSegment(n, null);
  }
  // Nothing left to run (empty input, or only blank lines): malformed —
  // the same result the unconditional final flush gave before newlines
  // became separators.
  if (segments.length === 0) return { kind: "malformed" };

  const trimmed = segments.map((s) => s.trim());
  if (trimmed.some((s) => s.length === 0)) return { kind: "malformed" };
  if (!includeMetadata) return { kind: "segments", segments: trimmed };
  return {
    kind: "segments",
    segments: trimmed,
    // Keep newlines in raw metadata: a backslash-newline is a line
    // continuation, not a segment separator, and trimming it would leave a
    // dangling backslash for the lossless word expander. Horizontal padding
    // is still safe to remove because it cannot change word boundaries here.
    rawSegments: rawSegments.map((s) => s.replace(/^[ \t\r]+|[ \t\r]+$/g, "")),
    separators,
    ...(heredocMutations.length > 0
      ? { heredocMutations: [...heredocMutations] }
      : {}),
  };
}

/**
 * Split a command into top-level `;`/`&&`/`||`/`|`/newline segments, or
 * return null when a forbidden shell control operator appears outside
 * quotes or a segment would be empty (e.g. `ls |`). Unquoted newlines
 * separate segments like `;` (blank lines are skipped, not malformed);
 * newlines inside quotes are literal argument content.
 */
export function scanBashSegments(command: string): string[] | null {
  const result = scanBashSegmentsDetailed(command);
  return result.kind === "segments" ? result.segments : null;
}
