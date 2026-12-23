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

/** find's own -exec argument terminators (the shell may already have eaten a
 *  bare trailing `;`, and `\;`/`\+` are the escaped forms find also accepts),
 *  plus the gate's sentinel for a legitimate escaped terminator. Exported so
 *  the gate's own find walker uses the identical set (no drift). */
export const EXEC_TERMINATORS = new Set([
  ";",
  "+",
  "\\;",
  "\\+",
  FIND_EXEC_SENTINEL,
]);

export interface FindExec {
  verb: FindExecVerb;
  /** The inner command tokens joined by single spaces, WITHOUT the trailing
   *  `;`/`+` terminator. Empty when the verb has no following command
   *  (e.g. a bare `find . -okdir`, which runs nothing). */
  inner: string;
}

export interface FindAnalysis {
  /** True when the first word is `find` (bare or a path like /usr/bin/find). */
  isFind: boolean;
  /** Destructive non-exec verbs present (`-delete`, `-fprint*`, `-fls`). */
  destructive: string[];
  /** Every `-exec`/`-execdir`/`-ok`/`-okdir` clause and its inner command. */
  execs: FindExec[];
}

const EMPTY: FindAnalysis = { isFind: false, destructive: [], execs: [] };

/** The command name, stripped of a directory path (`/usr/bin/find` → `find`). */
function commandName(firstWord: string | undefined): string {
  if (!firstWord) return "";
  const slash = firstWord.lastIndexOf("/");
  return slash >= 0 ? firstWord.slice(slash + 1) : firstWord;
}

/**
 * Analyze ONE find segment (already split from any `&&`/`;`/`|` chain by the
 * caller's bash scanner). Pass the raw segment string; it is whitespace-
 * normalized internally. A non-find segment yields `{ isFind: false, … }`.
 */
export function analyzeFindSegment(segment: string): FindAnalysis {
  const norm = (segment ?? "").trim().replace(/\s+/g, " ");
  if (!norm) return EMPTY;
  const words = norm.split(" ");
  if (commandName(words[0]) !== "find") return EMPTY;

  const destructive: string[] = [];
  const execs: FindExec[] = [];
  for (let i = 1; i < words.length; i++) {
    const t = words[i];
    if (!t.startsWith("-") || t.length <= 1) continue; // a path/predicate arg
    if (EXEC_VERBS.has(t as FindExecVerb)) {
      // Collect the inner command: tokens after the verb up to (not
      // including) the terminator, or to end-of-segment when the scanner
      // already consumed a bare trailing `;`.
      const inner: string[] = [];
      let j = i + 1;
      for (; j < words.length; j++) {
        if (EXEC_TERMINATORS.has(words[j])) break;
        inner.push(words[j]);
      }
      execs.push({ verb: t as FindExecVerb, inner: inner.join(" ") });
      i = j; // resume after the terminator (or at end)
      continue;
    }
    if (DESTRUCTIVE_VERBS.has(t)) {
      destructive.push(t);
      continue;
    }
    // Every other verb (-name/-type/-newer/…) and its value are predicate
    // arguments: irrelevant to the danger question, skipped here. Their own
    // boundary is enforced by the gate's find verb walker.
  }
  return { isFind: true, destructive, execs };
}
