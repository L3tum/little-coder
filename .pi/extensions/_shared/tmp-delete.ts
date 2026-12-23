/**
 * "Is this command PURELY a provably-`/tmp`-scoped deletion?" — the security
 * layer's carve-out that lets a recursive delete / `find -delete` /
 * `find … -exec rm …` run WITHOUT the always-confirm when the `dangerous`
 * sandbox scope is explicitly `allow`, but ONLY when every path it deletes is
 * proven to live inside `/tmp`.
 *
 * WHY this is so conservative: the destructive-confirm net is the last
 * backstop standing even when the user has allowed the dangerous scope, and
 * the coarse `rm -rf` regex can match a substring inside an argument (e.g.
 * `prog --msg "rm -rf /etc"`). Auto-allowing on a regex hit would let a
 * program that deletes `/etc` slip through. So this checker does NOT trust the
 * regex; it re-parses the command and returns `true` only when it can
 * POSITIVELY account for every destructive operation as a delete confined to
 * `/tmp`:
 *
 *   • every segment is an `rm` (with a recursive flag) or a `find`;
 *   • every path operand is provably under `/tmp/` (see `isProvablyUnderTmp`);
 *   • a `find` may only carry `-delete` (not `-fprint*`/`-fls`, which WRITE a
 *     report file) and its search roots are all under `/tmp`;
 *   • a `find … -exec CMD` inner `CMD` is itself such a delete, whose operands
 *     are `{}` (a path found under the — already tmp-bounded — roots) or a
 *     provably-`/tmp` literal;
 *   • nothing else: no command substitution, redirection, subshell, background,
 *     `sudo`, or any other head → fail closed (the caller confirms).
 *
 * It is dependency-free except `analyzeFindSegment` and performs no I/O. It is
 * a PURE classifier: it never mutates input and never throws.
 */
import { analyzeFindSegment } from "./find-exec.ts";

/** The real tmp dir. macOS `/tmp` is a symlink to `/private/tmp`, but a path
 *  written `/tmp/…` resolves to tmp content either way (rm/find act on the
 *  argument lexically), so the literal `/tmp/` prefix is what we require. */
const TMP_PREFIX = "/tmp/";

/** Strip a leading directory path from a command name (`/usr/bin/rm` → `rm`). */
function baseName(w: string): string {
  const s = w.lastIndexOf("/");
  return s >= 0 ? w.slice(s + 1) : w;
}

/**
 * A path operand that is PROVEN to resolve strictly inside `/tmp` — never
 * `/tmp` itself, never via `..`, never via expansion. Fails closed on any
 * doubt (relative path, `$`/backtick, a brace, a `..` segment, or a glob whose
 * static prefix is not `/tmp/`-rooted).
 *
 *   /tmp/x, /tmp/x/, /tmp/a*b, /tmp/.hidden*   → true
 *   /tmp, /tmp/, /tmp*                          → false (tmp itself / not in it)
 *   /tmp/../etc, /tmp/a/..                      → false (a `..` segment)
 *   /tmp/{a,/etc/x}                             → false (brace can inject `/`)
 *   rel/x, /etc, ~/x                            → false
 *
 * WHY `*`/`?`/`[]` are allowed but `{}` is not: glob `*`, `?` and a `[...]`
 * class can NEVER match a `/`, so a match always stays inside the directory
 * the glob's static prefix names — and the engine never returns `.`/`..` as a
 * match. Brace expansion, by contrast, is a purely textual BASH extension
 * whose alternatives may contain `/` and `..`, so it can jump a path out of
 * `/tmp`; refuse it (an exotic brace delete just falls back to confirming).
 */
export function isProvablyUnderTmp(p: string): boolean {
  if (!p) return false;
  if (/[`$]/.test(p)) return false; // no variable / command expansion is provable
  // Brace expansion can smuggle `/` (and `..`) into any alternative — see the
  // docstring — and those hide from the per-segment `..` scan below, so
  // `/tmp/{,../etc}` would otherwise slip through as "/tmp/-rooted".
  if (/[{}]/.test(p)) return false;
  // Reject any `..` path segment anywhere (lexical escape of /tmp).
  if (p.split("/").includes("..")) return false;
  const gi = p.search(/[*?[]/); // first glob char: * ? or a [char class]
  if (gi < 0) {
    // Concrete path: must be strictly inside /tmp (strip trailing slashes).
    return p.replace(/\/+$/, "").startsWith(TMP_PREFIX);
  }
  // Glob: every match lives under the directory that precedes the first glob
  // char, so THAT static prefix must already be inside /tmp.
  const staticPrefix = p.slice(0, gi);
  return staticPrefix.startsWith(TMP_PREFIX);
}

/** `{}` is find's placeholder for a path found under the (already tmp-bounded)
 *  roots; a literal like `/tmp/{}x` becomes a provable path once `{}` is seen
 *  as a match char. Anything else is judged as a concrete/glob path. */
function isProvTmpOrPlaceholder(tok: string): boolean {
  if (tok === "{}") return true;
  return isProvablyUnderTmp(tok.replace(/\{\}/g, "Z"));
}

/**
 * A minimal shell lexer that (a) respects single/double quotes and backslash
 * escapes, and (b) bails (unsafe) on anything whose effect we cannot reason
 * about: command substitution (`$(`, backtick), variable expansion outside
 * quotes, redirection, subshell parens, or an unterminated quote. `;`, `&`,
 * `|` and newline (all unescaped, unquoted) split segments; an ESCAPED `\;`
 * (find's terminator) stays inside its word, so `find … {} \;` lexes as ONE
 * segment with a `;` token.
 */
function lexCommand(cmd: string): { segments: string[][]; unsafe: boolean } {
  const segments: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let has = false; // cur has content (so a quoted empty "" still yields a word)
  const pushWord = () => {
    if (has) {
      words.push(cur);
      cur = "";
      has = false;
    }
  };
  const pushSegment = () => {
    pushWord();
    if (words.length) segments.push(words);
    words = [];
  };
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "\\") {
      const n = cmd[i + 1];
      if (n === undefined) return { segments, unsafe: true }; // trailing \
      cur += n; // escaped char taken literally (this is what keeps `\;` in-word)
      has = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      i++;
      let closed = false;
      while (i < cmd.length) {
        if (cmd[i] === "'") {
          closed = true;
          i++;
          break;
        }
        cur += cmd[i];
        has = true;
        i++;
      }
      if (!closed) return { segments, unsafe: true };
      continue;
    }
    if (c === '"') {
      i++;
      let closed = false;
      while (i < cmd.length) {
        const d = cmd[i];
        if (d === "\\") {
          const n = cmd[i + 1];
          if (n === undefined) return { segments, unsafe: true };
          cur += n;
          has = true;
          i += 2;
          continue;
        }
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        // A `$`/backtick inside double quotes still expands → cannot be proven.
        if (d === "$" || d === "`") return { segments, unsafe: true };
        cur += d;
        has = true;
        i++;
      }
      if (!closed) return { segments, unsafe: true };
      continue;
    }
    // Unquoted structural chars we refuse to reason about.
    if (c === "$" || c === "`" || c === "(" || c === ")" || c === "<" || c === ">")
      return { segments, unsafe: true };
    // Unquoted command separators → segment boundaries (collapse runs).
    if (c === ";" || c === "&" || c === "|" || c === "\n") {
      pushSegment();
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      pushWord();
      i++;
      continue;
    }
    cur += c;
    has = true;
    i++;
  }
  pushSegment();
  return { segments, unsafe: false };
}

/** `rm` with a recursive flag whose every operand is provably under /tmp. */
function rmIsTmpDelete(words: string[], placeholder: boolean): boolean {
  let recursive = false;
  let endOfOptions = false;
  const operands: string[] = [];
  for (let k = 1; k < words.length; k++) {
    const w = words[k];
    if (!endOfOptions && w === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && w.startsWith("-") && w.length > 1) {
      if (w === "--recursive") recursive = true;
      else if (w[1] !== "-" && /[rR]/.test(w)) recursive = true; // -r -R -rf -fr
      continue;
    }
    operands.push(w);
  }
  if (!recursive || operands.length === 0) return false;
  const chk = placeholder ? isProvTmpOrPlaceholder : isProvablyUnderTmp;
  return operands.every(chk);
}

const FIND_GLOBAL_OPTS = new Set(["-H", "-L", "-P"]);

/** `find` whose roots are under /tmp, carrying only `-delete` and/or `-exec`
 *  inners that are themselves tmp-confined deletes. Depth-guarded. */
function findIsTmpDelete(words: string[], placeholder: boolean, depth: number): boolean {
  if (depth > 4) return false;
  const roots: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (FIND_GLOBAL_OPTS.has(w)) continue; // global opts precede the paths
    if (w === "(" || w === "!" || w === ")") break;
    if (w.startsWith("-") && w.length > 1) break; // first predicate ends roots
    roots.push(w);
  }
  const chk = placeholder ? isProvTmpOrPlaceholder : isProvablyUnderTmp;
  // No explicit root defaults to "." (the workspace) → cannot be proven /tmp.
  if (roots.length === 0 || !roots.every(chk)) return false;
  const a = analyzeFindSegment(words.join(" "));
  if (!a.isFind) return false;
  // Not a delete at all (a plain search) → not our carve-out's job.
  if (a.destructive.length === 0 && a.execs.length === 0) return false;
  // -fprint/-fprintf/-fls WRITE a named report (not a bounded delete) → refuse.
  if (a.destructive.some((v) => v !== "-delete")) return false;
  for (const e of a.execs) {
    const inner = e.inner.trim();
    if (!inner) continue; // bare -exec with no command runs nothing
    const lexed = lexCommand(inner);
    if (lexed.unsafe || lexed.segments.length !== 1) return false;
    // Inside -exec, `{}` operands stand for a found path under the (tmp) roots.
    if (!segmentIsTmpDelete(lexed.segments[0], true, depth + 1)) return false;
  }
  return true;
}

function segmentIsTmpDelete(words: string[], placeholder: boolean, depth: number): boolean {
  if (words.length === 0) return false;
  const head = baseName(words[0]);
  if (head === "rm") return rmIsTmpDelete(words, placeholder);
  if (head === "find") return findIsTmpDelete(words, placeholder, depth);
  return false; // any other head (sudo, mkfs, an arbitrary prog) → refuse
}

/**
 * True when `command` is composed SOLELY of rm/find deletions that are each
 * provably confined to `/tmp` — the condition under which the security layer
 * stands its destructive-confirm down (only ever consulted when the caller has
 * already confirmed the `dangerous` scope is `allow`). Fail-closed: a bare
 * `rm`, an operand outside /tmp, `/tmp` itself, a `..`, a glob escaping /tmp,
 * command substitution, a `sudo`/`&&`-chain to anything else, or a `-delete`
 * rooted at the workspace all yield `false` (→ the caller confirms).
 */
export function isPureTmpDeletion(command: string): boolean {
  const lexed = lexCommand(command);
  if (lexed.unsafe) return false;
  if (lexed.segments.length === 0) return false;
  return lexed.segments.every((seg) => segmentIsTmpDelete(seg, false, 0));
}
