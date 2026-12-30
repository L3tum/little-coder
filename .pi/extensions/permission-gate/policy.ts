// Permission policy: safe-prefix boundary inspection, sandbox resolution,
// segment classification, exact-session recall, and bash gate decisions.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  scanBashSegments,
  scanBashSegmentsDetailed,
} from "../_shared/bash-segments.ts";
import { fileFreshnessKey } from "../_shared/freshness.mjs";
import {
  getAgentDir,
  pkgSettingsRoot,
  resolveLittleCoderSettings,
} from "../_shared/little-coder-settings.mjs";
import { isProjectTrustedFailClosed } from "../_shared/project-trust.mjs";
import {
  analyzeFindSegment,
  EXEC_TERMINATORS,
  FIND_EXEC_SENTINEL,
} from "../_shared/find-exec.ts";
import { isPureTmpDeletion } from "../_shared/tmp-delete.ts";
import {
  effectivePrefixPolicyForSources,
  type PrefixPolicyResult,
  type SecurityPrefixSources,
  type SecuritySessionPrefixScope,
} from "../_shared/security-policy.mjs";
import { getSafePrefixes } from "./allowlist.ts";
import {
  isNonTsDiagnosticCommand,
  isTypescriptDiagnosticCommand,
  matchesSafePrefix,
  normalizeCargoCommand,
} from "./command-patterns.ts";
import {
  isGuardedSecretPath,
  resolveCdTarget,
  isTrustedToolTempFilePath,
  isWithinDefaultAllowedTmp,
  isWithinUserSkillsRoot,
  isWithinWorkspace,
  resolveWorkspacePath,
} from "./workspace.ts";

// ── safe-prefix boundary inspection ─────────────────────────────────────────
//
// WHY this exists (threat model, 2026-08 external-boundary audit): the
// allowlist matched COMMAND NAMES ONLY. Every "cat "/"grep "/"find " entry
// pre-approved reading ANY path the arguments could name — `cat
// ~/.ssh/id_rsa`, `cat /etc/passwd`, `cat .env` ran with no prompt — and
// `find -delete` / `sed -i` silently pre-approved DELETION and in-place
// EDITS, including files the write guard protects (.env, .git/config,
// ~/.bashrc), and `rg --pre=/bin/sh` pre-approved ARBITRARY PROGRAM
// EXECUTION. Every other mechanism in this repo already treats those paths
// as gated: the read tool prompts on `.env`, the write/edit tools prompt on
// anything outside the workspace. The bash channel must not be the hole in
// that boundary — a prefix is pre-approved for IN-WORKSPACE USE, not for
// reaching anywhere on the filesystem.
//
// WHAT it does: before an allowlist match may classify as "safe", the
// segment's arguments are inspected:
//   1. WRITE/EXEC/OAQUE-PROGRAM FLAGS fail closed: in-place & write flags
//      (sed -i/--in-place, sort -o), find's -delete/-exec/-execdir/-ok*/
//      -fprint*/-fprintf/-fls, sed -f SCRIPTFILE (opaque program), fd
//      -x/--exec*, and --pre (every reader can be told to pipe files
//      through an arbitrary filter program). An UNRECOGNIZED find verb
//      also fails closed.
//   2. PATH ARGUMENTS must stay inside the same boundary the tool-call
//      extractor enforces — same exceptions (default-allowed tmp, the
//      user's skills root, trusted bash temp output files). READ-role
//      arguments additionally refuse the write-guard's guarded-secret set
//      (.env & co — mirrored from the security extension's H1 regexes,
//      MINUS the .git//node_modules/ subtrees, which tools may read).
//      WRITE targets (cp/mv destinations, touch/mkdir/rmdir targets)
//      outside the workspace prompt; in-workspace writes to guarded paths
//      do NOT prompt here — the security layer's H1 blocks those
//      UNCONDITIONALLY, and the double-prompt-regression tests pin
//      "gate allows, security blocks" as the one-voice answer.
//   3. TOKENS WITH UNRESOLVED EXPANSIONS fail closed. $HOME and $PWD are
//      understood (a $HOME/... path INSIDE the workspace stays allowed —
//      the boundary is about the workspace, not about $HOME); any other
//      $var/`backtick` cannot be proven bounded without executing.
//   4. SED SCRIPT CONTENT: its e/r/w commands execute programs or write /
//      read arbitrary files; scripts containing them fail closed (same
//      spirit as the awk program inspection above).
//
// PRECISION (daily use must stay prompt-free):
//   - pattern-leading commands (grep/rg/ag/fd/awk/sed): the FIRST
//     positional is a pattern/program, not a path — skipped, so `grep
//     "/etc/passwd" src/` (SEARCHING FOR A STRING) stays allowed; -e pins
//     the pattern as a flag value so all positionals are files.
//   - interpreters (python/node/…): first positional (the script) is
//     checked, the rest are opaque program arguments (the interpreter
//     prefix itself remains the allowlist's loud documented trade-off).
//   - isWithinWorkspace is realpath-based, so a symlink INSIDE the
//     workspace pointing at an outside file still prompts.
//
// ESCAPE HATCH / PRECEDENCE: an explicit `allow` prefix POLICY entry (the
// user's /allow UX, /sandbox-session, security.prefixes settings) SKIPS
// inspection for that segment — matching the security layer's "one explicit
// allow is one intent" rule (see the factory allowlisted-destructive
// suppression tests). Builtins WITHOUT such an entry are always inspected.
// FLAG checks run even when the caller passes no workspace anchor; PATH
// checks need the anchor — the gate hot path always passes ctx.cwd.

/**
/** How one allowlisted command's arguments are interpreted. Commands not
 *  in the table are NOT inspected (their pre-approval is the explicit user
 *  trust the allowlist header documents — git plumbing, curl, npm …). */
interface PrefixArgSpec {
  /** Argument direction for positionals (default "read" = the command
   *  reads them; "write" = it creates/changes them). */
  role?: "read" | "write";
  /** First positional is a pattern/program, not a path (grep/rg/ag/fd/awk/sed). */
  patternLeading?: boolean;
  /** …and is a sed SCRIPT: content-checked for e/r/w. */
  scriptCheck?: boolean;
  /** Interpreter: first positional is the script PATH (checked); the rest
   *  are opaque program arguments (skipped). */
  scriptFirst?: boolean;
  /** Positionals are test-name regexes, not plain paths (jest). */
  skipPositional?: boolean;
  /** cp/mv: last positional is the destination (write-role); the rest are
   *  sources (read-role). With -t/--target-directory all positionals are
   *  sources and the flag value is the destination. */
  cpMv?: boolean;
  /** Flag whose value is the pattern (sets "positionals are files" mode). */
  patternFlag?: string;
  /** Short flags consuming the next token as a non-path value (also
   *  matching bundled `-xy` forms and `-n5` inline values). */
  valueShort?: string;
  /** Short flags consuming a value that is a PATH to inspect. */
  pathValueShort?: string;
  /** Short flags consuming a SCRIPT value (content-checked, sed -e). */
  scriptValueShort?: string;
  /** Short flags consuming inline CODE (opaque, skipped: python -c, node -e —
   *  covered by the interpreter/python-family trade-offs). */
  codeShort?: string;
  /** Short flags that fail closed (write/exec semantics): sed -i/-f, sort -o, fd -x. */
  bailShort?: string;
  valueLong?: readonly string[];
  pathValueLong?: readonly string[];
  bailLong?: readonly string[];
}

/** Long flags that bail for EVERY inspected command. */
const GLOBAL_BAIL_LONG = new Set(["--pre", "--in-place", "--insert"]);

const PREFIX_ARG_SPECS: Record<string, PrefixArgSpec> = {
  cat: {},
  ls: {},
  head: { valueShort: "nc" },
  tail: { valueShort: "nc" },
  wc: {},
  cut: { valueShort: "df" },
  tr: {},
  comm: {},
  uniq: { valueShort: "fw" },
  diff: { valueShort: "xc" },
  sort: { valueShort: "ktS", bailShort: "o", bailLong: ["--output"] },
  du: {},
  df: {},
  file: {},
  stat: { valueShort: "ctf" },
  sha256sum: {},
  md5sum: {},
  realpath: {},
  readlink: {},
  touch: { role: "write", valueShort: "dt", pathValueShort: "r" },
  mkdir: { role: "write", valueShort: "m" },
  rmdir: { role: "write" },
  cp: {
    cpMv: true,
    pathValueShort: "t",
    valueLong: ["--backup", "--suffix"],
    pathValueLong: ["--target-directory"],
  },
  mv: {
    cpMv: true,
    pathValueShort: "t",
    valueLong: ["--backup", "--suffix"],
    pathValueLong: ["--target-directory"],
  },
  grep: {
    patternLeading: true,
    patternFlag: "-e",
    valueShort: "emABCDFd",
    pathValueShort: "f",
    valueLong: ["--include", "--exclude", "--exclude-dir", "--regexp"],
    pathValueLong: ["--file", "--exclude-from"],
  },
  rg: {
    patternLeading: true,
    patternFlag: "-e",
    pathValueShort: "f",
    valueShort: "eg",
    valueLong: ["--glob", "--regexp", "--type", "--threads"],
    pathValueLong: ["--file"],
  },
  ag: {
    patternLeading: true,
    patternFlag: "-e",
    pathValueShort: "f",
    valueShort: "G",
  },
  fd: {
    patternLeading: true,
    valueShort: "edt",
    bailShort: "x",
    bailLong: ["--exec", "--exec-batch"],
  },
  // find dispatches to its own verb walker (findSegmentNote).
  find: {},
  sed: {
    patternLeading: true,
    scriptCheck: true,
    patternFlag: "-e",
    scriptValueShort: "e",
    // -i = in-place edit; -f = script FILE (opaque program) — both bail.
    bailShort: "if",
    bailLong: ["--in-place", "--follow-symlinks"],
  },
  awk: { patternLeading: true, valueShort: "vF" },
  python: { scriptFirst: true, codeShort: "c", valueShort: "mO" },
  python3: { scriptFirst: true, codeShort: "c", valueShort: "mO" },
  node: { scriptFirst: true, codeShort: "e", valueLong: ["--eval", "--check"] },
  ruby: { scriptFirst: true, codeShort: "e" },
  perl: { scriptFirst: true, codeShort: "e" },
  pytest: {},
  tsc: { pathValueShort: "p", pathValueLong: ["--project"] },
  jest: { skipPositional: true },
};

/** GNU sed's e/r/w commands run programs / read+write arbitrary files.
 *  They appear at command start (optionally after an address); fail closed
 *  on any occurrence (a rare false prompt on a string literal is the
 *  accepted trade-off — same spirit as the awk program inspection). */
function sedScriptUnsafe(script: string): string | null {
  if (/(^|[;&\n])[ \t]*(\/[^/]*\/|[%0-9,$]+)?[ \t]*[rew]([ \t]|$)/.test(script))
    return `contains a sed "e"/"r"/"w" command (program execution / arbitrary file I/O)`;
  return null;
}

/** Resolve ONE argument token against the workspace boundary.
 *  Returns a human-readable bail note or null when the token is fine.
 *  role "read" also refuses guarded-secret paths; role "write" only
 *  refuses outside-workspace targets (in-workspace guarded writes are the
 *  security layer's H1 block, never a gate prompt — one-voice rule). */
function checkPathArg(
  token: string | undefined,
  cwd: string | undefined,
  role: "read" | "write",
  workspaceCwd: string | undefined = cwd,
): string | null {
  if (!cwd) return null; // no anchor → path proof impossible (flags still checked)
  if (!token || token.length === 0) return null;
  // The segment scanner keeps `\ ` escapes literal; strip one level so
  // "my\ file" resolves as bash sees it.
  const tok = token.replace(/\\(.)/g, "$1");
  const home = homedir();
  let expanded: string;
  if (tok === "~") expanded = home;
  else if (tok.startsWith("~/")) expanded = `${home}${sep}${tok.slice(2)}`;
  else if (tok === "$HOME" || tok === "${HOME}") expanded = home;
  else if (/^\$\{?HOME\}?\//.test(tok))
    expanded = `${home}${sep}${tok.replace(/^\$\{?HOME\}?\/+/, "")}`;
  else if (tok === "$PWD" || tok === "${PWD}") expanded = cwd;
  else if (/^\$\{?PWD\}?\//.test(tok))
    expanded = `${cwd}${sep}${tok.replace(/^\$\{?PWD\}?\/+/, "")}`;
  else if (/[$`]/.test(tok))
    return `names an unresolved expansion ("${tok}") — pre-approval cannot prove its boundary`;
  else expanded = tok;
  const resolved = resolveWorkspacePath(expanded, cwd);
  if (
    isWithinDefaultAllowedTmp(resolved) ||
    isWithinUserSkillsRoot(resolved) ||
    isTrustedToolTempFilePath(resolved)
  )
    return null;
  if (!isWithinWorkspace(workspaceCwd ?? cwd, resolved))
    return `${role === "write" ? "writes" : "reads/writes"} a path outside the workspace: "${resolved}"`;
  if (role === "read" && isGuardedSecretPath(resolved))
    return `reads a write-guarded path: "${resolved}"`;
  return null;
}

/** find gets its own walker: verbs (not "flags"), a closed set of
 *  value-verbs / path-verbs / booleans, and fail-closed on anything else
 *  (an unknown verb could be a new destructive form). */
/** find's exec verbs: they hand an arbitrary inner command to every matched
 *  file, so the segment's danger is the INNER command's danger. -ok/-okdir
 *  prompt per file at runtime but still execute the inner command, so they are
 *  treated exactly like -exec/-execdir for pre-approval. */
const FIND_EXEC_VERBS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** Guard against a self-nesting find (`find … -exec find … -exec …`) recursing
 *  the inspector without bound; beyond this the segment fails closed. */
const FIND_EXEC_MAX_DEPTH = 4;

function findSegmentNote(
  words: string[],
  cwd?: string,
  depth = 0,
  workspaceCwd: string | undefined = cwd,
): string | null {
  // Destructive verbs that act with NO inner command — they delete or write a
  // named report file regardless of anything else, so they always fail closed.
  const BAIL = new Set(["-delete", "-fprint", "-fprintf", "-fls"]);
  const PATH_VERBS = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);
  const VALUE_VERBS = new Set([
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
  ]);
  const BOOLS = new Set([
    "-print",
    "-print0",
    "-ls",
    "-quit",
    "-exit",
    "-empty",
    "-false",
    "-true",
    "-and",
    "-or",
    "-not",
    "-a",
    "-o",
    "-xdev",
    "-mount",
    "-follow",
    "-noleaf",
    "-depth",
    "-daystart",
    "-help",
    "-version",
  ]);
  for (let i = 1; i < words.length; i++) {
    const t = words[i];
    if (t.startsWith("-") && t.length > 1) {
      if (FIND_EXEC_VERBS.has(t)) {
        // find will run the INNER command on every matched file. Check the
        // inner command's OWN boundary here — its paths must stay inside the
        // workspace and off guarded secrets, and its write/exec flags must
        // bail — exactly as if it ran standalone. Its COMMAND-level danger (an
        // unknown program, `rm`, an interpreter, …) is decided by
        // classifySegment, which scopes the whole find segment by its inner
        // command; this note carries only the boundary. A bare exec verb with
        // no inner command (e.g. `find . -okdir`) runs nothing, so it bails
        // nowhere.
        if (depth >= FIND_EXEC_MAX_DEPTH)
          return `nests find ${t} beyond the safe inspection depth`;
        const inner: string[] = [];
        let j = i + 1;
        for (; j < words.length; j++) {
          if (EXEC_TERMINATORS.has(words[j])) break;
          inner.push(words[j]);
        }
        const innerStr = inner.join(" ").trim();
        if (innerStr) {
          const innerNote = safePrefixBoundaryNote(
            innerStr,
            cwd,
            depth + 1,
            workspaceCwd,
          );
          if (innerNote)
            return `runs "${innerStr}" via ${t}, which ${innerNote}`;
        }
        i = j; // resume after the exec terminator (or at end of segment)
        continue;
      }
      if (BAIL.has(t)) return `carries the destructive find verb "${t}"`;
      if (PATH_VERBS.has(t)) {
        const note = checkPathArg(words[++i], cwd, "read", workspaceCwd);
        if (note) return note;
        continue;
      }
      if (VALUE_VERBS.has(t)) {
        i++;
        continue;
      }
      if (BOOLS.has(t)) continue;
      return `carries an unrecognized find verb "${t}" — pre-approval cannot prove what it does`;
    }
    const note = checkPathArg(t, cwd, "read", workspaceCwd);
    if (note) return note;
  }
  return null;
}

/** Flag/positional walk for one spec'd command (find handled elsewhere). */
function inspectPrefixedArgs(
  words: string[],
  spec: PrefixArgSpec,
  cwd: string | undefined,
  depth = 0,
  workspaceCwd: string | undefined = cwd,
): string | null {
  const cmd = words[0];
  if (cmd === "find") return findSegmentNote(words, cwd, depth, workspaceCwd);
  const positionals: string[] = [];
  let patternFlagSeen = false;
  let sawTargetDir = false;
  for (let i = 1; i < words.length; i++) {
    const t = words[i];
    if (t === "--") {
      for (i++; i < words.length; i++) positionals.push(words[i]);
      break;
    }
    if (t === "-") continue; // stdin
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq >= 0 ? t.slice(0, eq) : t;
      const inline = eq >= 0 ? t.slice(eq + 1) : null;
      if (GLOBAL_BAIL_LONG.has(name) || spec.bailLong?.includes(name))
        return `carries the write/exec/external-program flag "${name}"`;
      if (spec.patternFlag && name === spec.patternFlag) {
        patternFlagSeen = true;
        if (!inline) i++;
        continue;
      }
      if (spec.pathValueLong?.includes(name)) {
        const note = checkPathArg(
          inline ?? words[++i],
          cwd,
          "read",
          workspaceCwd,
        );
        if (note) return note;
        continue;
      }
      if (spec.valueLong?.includes(name)) {
        if (!inline) i++;
        continue;
      }
      // Known-boolean or unknown long: treated boolean. A `--flag=value`
      // carries its own value (consumed above); the token after a bare
      // unknown long falls through to the positional walk — checked as a
      // path, which is the safe direction.
      continue;
    }
    if (t.startsWith("-") && t.length > 1) {
      const letters = t.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (spec.bailShort?.includes(ch))
          return `carries the write/exec flag "-${ch}"`;
        const isPath = spec.pathValueShort?.includes(ch);
        const isScript = spec.scriptValueShort?.includes(ch);
        const isVal =
          isPath ||
          isScript ||
          spec.codeShort?.includes(ch) ||
          spec.patternFlag === `-${ch}` ||
          spec.valueShort?.includes(ch);
        if (!isVal) continue; // known-bool or unknown short → boolean
        if (spec.patternFlag === `-${ch}`) patternFlagSeen = true;
        if (cmd === "cp" || cmd === "mv")
          sawTargetDir = sawTargetDir || ch === "t";
        let val = letters.slice(k + 1);
        if (!val) val = words[++i] ?? "";
        if (isPath) {
          const note = checkPathArg(
            val,
            cwd,
            (cmd === "cp" || cmd === "mv") && ch === "t" ? "write" : "read",
            workspaceCwd,
          );
          if (note) return note;
        } else if (isScript) {
          const note = sedScriptUnsafe(val);
          if (note) return note;
        }
        break; // value consumed; bundle ends here (bash semantics)
      }
      continue;
    }
    positionals.push(t);
  }
  if (spec.skipPositional) return null;
  let start = 0;
  if (spec.patternLeading && !patternFlagSeen && positionals.length > 0) {
    if (spec.scriptCheck) {
      const note = sedScriptUnsafe(positionals[0]);
      if (note) return note;
    }
    start = 1;
  }
  if (spec.scriptFirst && positionals.length > 0) {
    // Interpreter: the script path is a read; the rest are opaque args.
    return checkPathArg(positionals[0], cwd, "read", workspaceCwd);
  }
  if (spec.cpMv) {
    const sources = sawTargetDir ? positionals : positionals.slice(0, -1);
    const dests = sawTargetDir ? [] : positionals.slice(-1);
    for (const p of sources) {
      const note = checkPathArg(p, cwd, "read", workspaceCwd);
      if (note) return note;
    }
    for (const p of dests) {
      const note = checkPathArg(p, cwd, "write", workspaceCwd);
      if (note) return note;
    }
    return null;
  }
  const role = spec.role ?? "read";
  for (const p of positionals.slice(start)) {
    const note = checkPathArg(p, cwd, role, workspaceCwd);
    if (note) return note;
  }
  return null;
}

/**
 * Boundary verdict for one command segment that the allowlist matched.
 * Returns a bail note (pre-approval WITHHELD) or null (keep the
 * pre-approval). Pure + cheap; called from classifySegment and again when
 * building the block/ask reason (same recompute pattern as awkProgramUnsafe).
 */
export function safePrefixBoundaryNote(
  segment: string,
  cwd?: string,
  depth = 0,
  workspaceCwd: string | undefined = cwd,
): string | null {
  try {
    const c = segment.trim().replace(/\s+/g, " ");
    if (c.length === 0) return null;
    const words = c.split(" ");
    const spec = PREFIX_ARG_SPECS[words[0]];
    if (!spec) return null;
    return inspectPrefixedArgs(words, spec, cwd, depth, workspaceCwd);
  } catch {
    return "argument inspection failed (fail closed)";
  }
}

/**
 * For a command that starts with `cd`, return the command chained after the
 * leading cd target and its `&&`/`;`/newline separator ("" for a bare `cd`),
 * or "" when the cd line cannot be parsed as a plain path chain. Only
 * horizontal whitespace may separate `cd` from its target: a newline right
 * after `cd` (or its whitespace) terminates the cd parse — the next line is
 * NOT the target (it is a separate segment, re-checked below). The `s` flag
 * lets the chained remainder span multiple lines — the recursive
 * evaluateBashGated re-scans it, so a multi-line remainder is still checked
 * segment-by-segment and nothing smuggles through.
 */
interface CdChainRemainder {
  text: string;
  separator: "&&" | ";" | "newline" | null;
}

function stripLeadingCdChain(command: string): CdChainRemainder | null {
  const c = command.trim();
  const m = c.match(
    /^cd(?:[ \t]+([^;&|`$<>\n]+))?(?:[ \t]*(&&|;|\n)[ \t]*(.*))?$/s,
  );
  if (m) {
    if (m[2] === undefined) return { text: "", separator: null };
    const text = m[3] ?? "";
    if (text.trim() === "") return null;
    return {
      text,
      separator: m[2] === "&&" ? "&&" : m[2] === ";" ? ";" : "newline",
    };
  }

  // The plain-path regex above cannot see redirects in the cd head. Fall
  // back to a quote-aware separator walk for those heads; null means the
  // chain is malformed or unsupported and must not become an empty allow.
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let escaped = false;
  let comment = false;
  const remainderAfter = (
    index: number,
    separator: "&&" | ";" | "newline",
  ): CdChainRemainder | null => {
    const text = c.slice(index).replace(/^[ \t]*/, "");
    return text.trim() === "" ? null : { text, separator };
  };
  for (let i = 2; i < c.length; i++) {
    const ch = c[i];
    if (comment) {
      if (ch === "\n") return remainderAfter(i + 1, "newline");
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (quote !== "'" || ansiC) escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        ansiC = false;
      }
      continue;
    }
    if (ch === "$" && c[i + 1] === "'") {
      quote = "'";
      ansiC = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 2 || /[ \t;&|()]/.test(c[i - 1]))) {
      comment = true;
      continue;
    }
    if (ch === ";") return remainderAfter(i + 1, ";");
    if (ch === "\n") return remainderAfter(i + 1, "newline");
    if (ch === "&" && c[i + 1] === "&") return remainderAfter(i + 2, "&&");
    if (ch === "&" && c[i + 1] === ">") continue; // &> / &>>
    if ((ch === ">" || ch === "<") && c[i + 1] === "&") {
      i++; // >& / <& fd duplication
      continue;
    }
    if (ch === "<" && c[i + 1] === "<") return null; // heredoc/here-string
    if (ch === "|" || ch === "&" || ch === "(" || ch === "`" || ch === "$")
      return null;
  }
  return quote !== null || escaped ? null : { text: "", separator: null };
}

const ADVISORY_SUFFIX =
  "To have the user execute this command, call the tool 'dangerous_tool' " +
  "with the same command (and an optional timeout) — it prompts " +
  "'Dangerous Command, Execute?' and, if approved, executes the command and " +
  "returns its output. Do not use ask_user for this.\n" +
  "Use /sandbox <python|typescript|dangerous> <allow|deny|ask> to change a " +
  "sandbox policy";

// ─────────────────────────────────────────────────────────────────────────────
// Sandbox policies: allow / deny / ask for language families + the catch-all
// "dangerous" scope (everything the safe-prefix allowlist does not
// pre-approve).
//
//   little_coder.sandbox = { "python": "ask", "typescript": "deny",
//                            "dangerous": "allow" }
//
// Precedence (per scope, fail-safe). Each scope is resolved INDEPENDENTLY
// — a partial `little_coder.sandbox` object in one level only wins for the
// scopes it actually defines; a scope the level does not define (or whose
// value does not parse) falls through to the next level for THAT scope:
// env var (LITTLE_CODER_SANDBOX_PYTHON / LITTLE_CODER_SANDBOX_TYPESCRIPT /
// LITTLE_CODER_SANDBOX_DANGEROUS) → trust-gated settings (project scope
// only when the repo is trusted, then global, then pkg-shipped — the
// standard resolveLittleCoderSettings sources) → defaults (all three
// scopes: ask — nothing the allowlist does not pre-approve runs silently).
// A settings hiccup must never break the gate (worst case: defaults).
//
// Scope semantics for a command whose segments classify into a scope:
//   allow — the scope's whitelisted entries stay pre-approved (opt-in:
//           set it with /sandbox or a settings file);
//   deny  — blocked, with a reason pointing the agent at dangerous_tool;
//   ask   — a 'Dangerous Command, Execute?' prompt (bell, like ask_user);
//           approved → the command executes, denied → blocked (the default).
//
// The python scope covers the whitelisted entries that run python code
// (python / python3 / pytest); the typescript scope covers the whitelisted
// TS toolchain entries (tsc / jest) plus the TS diagnostics that execute
// repo code (npx tsc --noEmit, npx vitest, npm run typecheck|lint|test).
// `npm list`/`npm view` and `npx skills` are read-only diagnostics and stay
// unconditionally safe. A policy governs its whole family regardless of
// where an allow entry came from (a /allow "python3 " does NOT resurrect
// execution while python: deny — the stricter, more explicit policy wins).
//
// The dangerous scope is the catch-all: any segment that matches NO
// effective prefix (built-in ∪ env ∪ settings), and any forbidden shell
// operator / malformed command. Its default is ask, so out of the box every
// command the allowlist does not pre-approve is user-confirmed.
export type SandboxPolicy = "allow" | "deny" | "ask";
export type SandboxScope = "python" | "typescript" | "dangerous";

export interface SandboxPolicies {
  python: SandboxPolicy;
  typescript: SandboxPolicy;
  dangerous: SandboxPolicy;
}

export const DEFAULT_SANDBOX_POLICIES: SandboxPolicies = {
  python: "ask",
  typescript: "ask",
  dangerous: "ask",
};

/**
 * The pre-policy allow/deny gate (python/typescript allowed, dangerous
 * denied) — the classic SAFE_PREFIXES whitelist. isSafeBash/bashBlockReason
 * keep reporting against this classic view: they answer "does the allowlist
 * pre-approve this command?", independent of the interactive defaults.
 */
export const CLASSIC_GATE_POLICIES: SandboxPolicies = {
  python: "allow",
  typescript: "allow",
  dangerous: "deny",
};

export const SANDBOX_SCOPES: readonly SandboxScope[] = [
  "python",
  "typescript",
  "dangerous",
];

const SANDBOX_POLICY_VALUES: readonly string[] = ["allow", "deny", "ask"];

export const SANDBOX_ENV: Record<SandboxScope, string> = {
  python: "LITTLE_CODER_SANDBOX_PYTHON",
  typescript: "LITTLE_CODER_SANDBOX_TYPESCRIPT",
  dangerous: "LITTLE_CODER_SANDBOX_DANGEROUS",
};

export function parseSandboxPolicy(value: unknown): SandboxPolicy | null {
  return typeof value === "string" && SANDBOX_POLICY_VALUES.includes(value)
    ? (value as SandboxPolicy)
    : null;
}

/** Whitelisted entries that run python code (interpreter + test runner). */
export const PYTHON_SAFE_PREFIXES: readonly string[] = [
  "python ",
  "python3 ",
  "pytest",
  "pytest ",
];

/** Whitelisted entries that run the TS toolchain (compiler + test runner). */
export const TYPESCRIPT_SAFE_PREFIXES: readonly string[] = [
  "tsc",
  "tsc ",
  "jest",
  "jest ",
];

/** The level that supplied a scope's policy (for the status views). */
export type SandboxPolicySource =
  "default" | "env" | "project" | "global" | "pkg" | "session";

/** Result of per-scope sandbox policy resolution, with per-scope sources. */
export interface SandboxPolicyResolution {
  policies: SandboxPolicies;
  sources: Record<SandboxScope, SandboxPolicySource>;
}

type SettingsNamespaces = {
  project: Record<string, unknown> | null;
  global: Record<string, unknown> | null;
  pkg: Record<string, unknown> | null;
};

type SettingsLevel = "project" | "global" | "pkg";

/**
 * First settings level (trusted project → global → pkg) whose
 * `sandbox[scope]` value PARSES — a per-scope walk, so a partial object at
 * one level never shadows other scopes at a lower level. Returns null when
 * no level supplies a valid value for this scope.
 */
function resolveSettingsPolicyForScope(
  r: SettingsNamespaces,
  trusted: boolean,
  scope: SandboxScope,
): [SandboxPolicy, SettingsLevel] | null {
  const candidates: Array<[SettingsLevel, Record<string, unknown> | null]> = [];
  if (trusted && r.project) candidates.push(["project", r.project]);
  if (r.global) candidates.push(["global", r.global]);
  if (r.pkg) candidates.push(["pkg", r.pkg]);
  for (const [level, ns] of candidates) {
    const sandbox = ns ? (ns as Record<string, unknown>)["sandbox"] : undefined;
    if (sandbox && typeof sandbox === "object" && !Array.isArray(sandbox)) {
      const parsed = parseSandboxPolicy(
        (sandbox as Record<string, unknown>)[scope],
      );
      if (parsed) return [parsed, level];
    }
  }
  return null;
}

/**
 * Resolve the effective sandbox policies for `cwd` (see the section header):
 * per-scope env var → settings (first parseable value, trusted project →
 * global → pkg) → defaults. Never throws; a settings read failure simply
 * contributes nothing (env/default still apply).
 */
export function resolveSandboxPoliciesDetailed(
  cwd: string,
): SandboxPolicyResolution {
  const policies: SandboxPolicies = { ...DEFAULT_SANDBOX_POLICIES };
  const sources: Record<SandboxScope, SandboxPolicySource> = {
    python: "default",
    typescript: "default",
    dangerous: "default",
  };
  let r: SettingsNamespaces | null = null;
  let trusted = false;
  try {
    const resolved = resolveLittleCoderSettings(cwd);
    r = {
      project: resolved.project,
      global: resolved.global,
      pkg: resolved.pkg,
    };
    trusted = isProjectTrustedFailClosed(cwd, resolved.defaultProjectTrust);
  } catch {
    // settings hiccup — settings levels contribute nothing
  }
  for (const scope of SANDBOX_SCOPES) {
    const fromEnv = parseSandboxPolicy(process.env[SANDBOX_ENV[scope]]);
    if (fromEnv) {
      policies[scope] = fromEnv;
      sources[scope] = "env";
      continue;
    }
    if (r) {
      const hit = resolveSettingsPolicyForScope(r, trusted, scope);
      if (hit) {
        policies[scope] = hit[0];
        sources[scope] = hit[1];
        continue;
      }
    }
  }
  return { policies, sources };
}

/**
 * Policies only (back-compat entry point for existing importers/tests).
 * @see resolveSandboxPoliciesDetailed for the per-scope sources.
 */
export function resolveSandboxPolicies(cwd: string): SandboxPolicies {
  return resolveSandboxPoliciesDetailed(cwd).policies;
}

// ── freshness-keyed memo (the per-bash-call hot path) ─────────────────────
// The gate resolves the policies once per bash call; without a memo that
// means up to three full settings-file reads + the trust store on EVERY
// shell command. The memo keys on lstat `${mtimeMs}:${size}` freshness of
// every file the resolution can read (project/global/pkg settings + the
// trust store) plus the three sandbox env vars — so a /sandbox edit,
// settings change, trust change or env change flips the key and the next
// call re-resolves (no reload), while steady-state calls are lstat-only.
// Same pattern as bash-cwd's bash_max_output_bytes limit and the
// settings module's fileFreshnessKey.
let sandboxPolicyMemo: {
  key: string;
  resolution: SandboxPolicyResolution;
} | null = null;

/** Test helper: drop the freshness-keyed resolution memo. */
export function resetSandboxPolicyMemo(): void {
  sandboxPolicyMemo = null;
}

function sandboxPolicyMemoKey(cwd: string): string {
  return [
    `sandbox|${cwd}|`,
    fileFreshnessKey(join(cwd, ".pi", "settings.json")) ?? "-",
    fileFreshnessKey(join(getAgentDir(), "settings.json")) ?? "-",
    fileFreshnessKey(join(pkgSettingsRoot(), ".pi", "settings.json")) ?? "-",
    fileFreshnessKey(join(getAgentDir(), "trust.json")) ?? "-",
    process.env[SANDBOX_ENV["python"]] ?? "-",
    process.env[SANDBOX_ENV["typescript"]] ?? "-",
    process.env[SANDBOX_ENV["dangerous"]] ?? "-",
  ].join("|");
}

/**
 * Per-scope resolution (see resolveSandboxPoliciesDetailed), memoized on
 * the freshness key above. Never throws (falls through to the uncached
 * resolver, which is itself fail-safe). The returned resolution object is
 * memoized by reference — treat it as read-only.
 */
export function resolveSandboxPoliciesDetailedCached(
  cwd: string,
): SandboxPolicyResolution {
  const key = sandboxPolicyMemoKey(cwd);
  if (sandboxPolicyMemo && sandboxPolicyMemo.key === key)
    return sandboxPolicyMemo.resolution;
  const resolution = resolveSandboxPoliciesDetailed(cwd);
  sandboxPolicyMemo = { key, resolution };
  return resolution;
}

/**
 * Decision for a bash command under the sandbox gate.
 * - allow: the command is pre-approved (every segment is safe under the
 *   given policies) — execute as-is.
 * - ask: some segment (or the command's shell structure) is governed by a
 *   policy set to 'ask' — the caller prompts the user ('Dangerous Command,
 *   Execute?'); approved → execute, denied → block.
 * - block: a 'deny' policy applies — the command is blocked with `reason`
 *   (which points the agent at the dangerous_tool tool).
 */
export interface BashGateDecision {
  kind: "allow" | "ask" | "block";
  /** Human-readable explanation (ask/block). Empty for allow. */
  reason: string;
  /** The sandbox scope whose policy decided this (ask/block). */
  scope?: SandboxScope;
  /** The offending segment, if any (ask/block). */
  segment?: string;
  /** Set on an allow decision that passed a DANGEROUS-scope segment by
   *  the sandbox policy (dangerous: allow — the no-prompt auto-allow).
   *  The dangerous-call flagging keys on this to mark the session
   *  "auto-allowed"; absent on every other allow (allowlisted / scope
   *  allow), so existing decision shapes are unchanged. */
  dangerousAutoAllow?: boolean;
  /** Set when the allow came solely from the provably-/tmp recursive-delete
   *  exception while the dangerous scope is `ask`. Manual mode still blocks
   *  this exception; it is not a policy-level pre-approval. */
  tmpDeleteAutoAllow?: boolean;
}

type SegmentClass = "safe" | SandboxScope;

function matchesAnyPrefix(
  command: string,
  prefixes: readonly string[],
): boolean {
  return prefixes.some((p) => matchesSafePrefix(command, p));
}

/** Prefix-list match only (no diagnostic shortcut): the raw segment or its
 *  cargo-normalized form against the effective allowlist. */
function matchesAllowList(
  segment: string,
  prefixes: readonly string[],
): boolean {
  const normalized = normalizeCargoCommand(segment);
  return (
    matchesAnyPrefix(segment, prefixes) ||
    (normalized !== segment && matchesAnyPrefix(normalized, prefixes))
  );
}

/**
 * Classify one scanned segment against the sandbox policies:
 * - non-TS diagnostics (npm list/view, npx skills) are unconditionally safe;
 * - a TS diagnostic / python-family / TS-family match is safe only when its
 *   policy is 'allow' (a deny/ask policy overrides ANY allowlist entry for
 *   that family — the stricter, explicit policy wins);
 * - any other effective-prefix match (built-in ∪ env ∪ settings) is safe —
 *   SUBJECT to the safe-prefix boundary inspection (safePrefixBoundaryNote:
 *   a matched prefix may not read outside the workspace, touch guarded
 *   secrets, or carry write/exec flags; an explicit prefix-policy `allow`
 *   entry opts the segment out, see the overlay param);
 * - otherwise it's the catch-all "dangerous" scope.
 *
 * overlay.cwd is the current shell directory for resolving relative paths;
 * overlay.workspaceCwd is the original workspace boundary (absent cwd = the
 * classic pure-membership view: flag checks still run, path checks skip).
 * overlay.explicitAllow = the segment carries an explicit `allow` prefix
 * POLICY (user /allow, session store, security.prefixes) — that explicit
 * intent skips the boundary inspection ("one allow is one intent", same
 * precedence the security layer applies to its destructive confirms).
 */
function classifySegment(
  segment: string,
  prefixes: readonly string[],
  policies: SandboxPolicies,
  overlay?: {
    cwd?: string;
    workspaceCwd?: string;
    explicitAllow?: boolean;
    depth?: number;
  },
): SegmentClass {
  // Diagnostic and prefix matching retains the traditional whitespace
  // collapse. Keep a second, newline-preserving form for awk inspection:
  // awk comments end at a newline, and later lines may still be unsafe.
  const c = segment.trim().replace(/\s+/g, " ");
  const inspectionSegment = segment.trim().replace(/[^\S\r\n]+/g, " ");
  if (c.length === 0) return "dangerous";
  const inspect = overlay && !overlay.explicitAllow;
  // Recursion guard for find -exec scoping (`find … -exec find …`).
  if ((overlay?.depth ?? 0) >= FIND_EXEC_MAX_DEPTH) return "dangerous";
  if (isNonTsDiagnosticCommand(c)) return "safe";
  if (isTypescriptDiagnosticCommand(c))
    return policies.typescript === "allow" ? "safe" : "typescript";
  if (matchesAnyPrefix(c, PYTHON_SAFE_PREFIXES)) {
    if (policies.python !== "allow") return "python";
    // A family-wide "python may run" policy governs EXECUTION; the
    // external-file boundary still holds (`python ~/.hidden.py` prompts
    // even with python=allow).
    return inspect &&
      safePrefixBoundaryNote(c, overlay.cwd, 0, overlay.workspaceCwd)
      ? "dangerous"
      : "safe";
  }
  if (matchesAnyPrefix(c, TYPESCRIPT_SAFE_PREFIXES))
    return policies.typescript === "allow" ? "safe" : "typescript";
  // awk is allowlisted for read-only text inspection, but its program is
  // code: a program that shells out (or is not inspectable) is caught all
  // the same as any other unlisted command. See awkProgramUnsafe.
  if (isAwkCommand(inspectionSegment)) {
    if (awkProgramUnsafe(inspectionSegment)) return "dangerous";
    // The program check covers the PROGRAM; file arguments are reads.
    return inspect &&
      safePrefixBoundaryNote(c, overlay.cwd, 0, overlay.workspaceCwd)
      ? "dangerous"
      : "safe";
  }
  if (matchesAllowList(c, prefixes)) {
    if (
      inspect &&
      safePrefixBoundaryNote(c, overlay.cwd, 0, overlay.workspaceCwd)
    )
      return "dangerous";
    // A find with -exec is only as safe as the command it runs: scope the
    // whole find segment by its INNER command (strictest wins), so a plain
    // search and `find … -exec grep …` stay safe while `find … -exec rm …` /
    // an unknown program fall under the (policy-governed) dangerous scope
    // instead of being silently auto-approved. The inner command's file
    // boundary was already checked by safePrefixBoundaryNote above.
    if (inspect && isFindCommand(c)) {
      const analysis = analyzeFindSegment(c);
      if (analysis.execs.length > 0) {
        let worst: SegmentClass = "safe";
        for (const e of analysis.execs) {
          if (!e.inner.trim()) continue; // a bare exec verb runs nothing
          const inner = classifySegment(e.inner, prefixes, policies, {
            ...overlay,
            depth: (overlay?.depth ?? 0) + 1,
          });
          if (inner === "dangerous") return "dangerous";
          if (inner === "typescript") worst = "typescript";
          else if (inner === "python" && worst === "safe") worst = "python";
        }
        return worst;
      }
    }
    return "safe";
  }
  return "dangerous";
}

/** True when the segment's command name is `find` (bare or a path form). */
function isFindCommand(segment: string): boolean {
  const first = segment.trim().split(/\s+/)[0] ?? "";
  const slash = first.lastIndexOf("/");
  return (slash >= 0 ? first.slice(slash + 1) : first) === "find";
}

// ---------------------------------------------------------------------------
// awk program inspection (the overlay that makes `awk ` safe)
// ---------------------------------------------------------------------------
// An awk program is code, and POSIX awk can reach the shell from it:
//   1. system("cmd")           — runs a shell
//   2. print/printf … | "cmd"  — command pipe (output)
//   3. "cmd" | getline var     — command pipe (input)
// plus gawk's coprocess extensions (`coproc "cmd"`, `@ "cmd"`, `|&`)
// — and mutate files WITHOUT any shell at all:
//   4. print/printf … > "file" — file-write redirection (`>>` appends)
// classifySegment therefore inspects every awk segment and treats a
// program that uses any of these — or whose program text is not
// inspectable — as a "dangerous"-scope segment (ask/deny like any other
// unlisted command), with a reason that names the cause.
//
// The bash scanner strips quotes (quoted content is inlined verbatim), so
// the segment text can no longer tell which word was the program and which
// were file arguments. We fail closed on that ambiguity: EVERY word from
// the program word onward is scanned as if it were program text.
// Consequences:
//   - a file argument containing a lone `|`, `system(`, `@`, or an odd
//     `/` can cause a FALSE POSITIVE (blocked) — rare, safe direction;
//   - file arguments are DATA to awk and can never execute — so there are
//     no false negatives from the treatment.
// A `$VAR`/`${...}`/`$N` form inside the program text is treated as inert
// data — the same stance the gate takes toward expansion values everywhere
// else: the full command text (including any variable assignments in
// earlier segments of the chain) is what the user approves. `$(…)` and
// backticks never reach here: the bash scanner already forbids them.
// An UNTERMINATED string/regex at end of segment is ALLOWED: awk compiles
// the whole program before executing anything, so a program that fails to
// parse cannot execute at all (awk reports a syntax error and runs nothing).

function isAwkCommand(segment: string): boolean {
  return segment === "awk" || segment.startsWith("awk ");
}

/** True when the awk segment's program executes shell commands, writes
 *  files (print/printf redirection), or is not inspectable (see the
 *  section comment above). */
function awkProgramUnsafe(segment: string): boolean {
  // Keep newlines in the program text. A `#` comment ends at the newline;
  // collapsing it to a space would hide unsafe later lines.
  const words = segment
    .trim()
    .replace(/[^\S\r\n]+/g, " ")
    .split(/ +/);
  let i = 1; // words[0] === "awk"
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    if (w === "--") {
      i += 1;
      break;
    }
    if (w === "-v") {
      i += 2; // -v assignment: the value is data, not code
      continue;
    }
    if (w === "-F") {
      i += 2; // -F sep: the separator is data
      continue;
    }
    if (w.startsWith("-F")) {
      i += 1; // -F<sep> combined form
      continue;
    }
    if (w.startsWith("-f") || w.startsWith("--file")) return true; // program from a file: uninspectable
    // Any other flag (-W, -b, --lint, …) is not modeled: fail closed.
    return true;
  }
  if (i >= words.length) return true; // no program: awk reads it from stdin
  // Program word through end of segment, scanned as program text (file
  // words included — see the section comment).
  return awkTextExecutesShell(words.slice(i).join(" "));
}

// `/` starts a regex (not division) when the last significant code token
// is one of these — or at input start (""), where awk's main-rule pattern
// position sits.
const AWK_REGEX_CONTEXT = new Set([
  "",
  "(",
  "{",
  "}",
  ";",
  ",",
  "?",
  ":",
  "op",
  "if",
  "while",
  "for",
  "in",
  "do",
  "else",
  "return",
  "print",
  "printf",
]);

const AWK_KEYWORDS = new Set([
  "if",
  "while",
  "for",
  "in",
  "do",
  "else",
  "return",
  "print",
  "printf",
]);

/** Scan awk program text (quotes already stripped by the bash scanner)
 *  for shell-execution constructs and file mutations. True on: a
 *  `system` call; a lone `|` (command pipe — `||` is logical OR and
 *  safe); `@` or `coproc` (gawk coprocess); `>` (or `>>`) inside a
 *  print/printf statement (file-write redirection — in awk a print
 *  statement's `>` is NEVER a comparison). String literals, comments,
 *  and regex literals are skipped. */
function awkTextExecutesShell(text: string): boolean {
  let last = ""; // last significant code token (drives the `/` context)
  // Set once a print/printf statement word is seen, cleared at statement
  // boundaries (`;` `{` `}`). In awk, print and printf are statement-form
  // builtins (print is reserved; printf has no expression form), so a
  // word that IS one of them IS the statement — fail closed on the
  // ambiguity, same stance as the file-argument treatment above.
  let printCtx = false;
  // Parentheses nest inside a print expression. A `>` at depth zero is a
  // redirection; one inside parentheses is a comparison and must not block.
  let printDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    // Horizontal whitespace is not a token. In particular, preserve the
    // previous token so `print /regex/` and division after a value are
    // distinguished correctly.
    if (ch === " " || ch === "\t") continue;
    if (ch === '"' || ch === "'") {
      const end = skipAwkQuoted(text, i, ch);
      if (end < 0) return false; // unterminated: unparseable → cannot run
      i = end - 1; // the loop increment must land on the next operator
      last = "value";
      continue;
    }
    if (ch === "#") {
      // Skip to (but do not consume) the newline. Later lines are still code.
      while (i + 1 < text.length && text[i + 1] !== "\n") i += 1;
      continue;
    }
    if (ch === "|") {
      if (text[i + 1] === "|") {
        i += 1; // logical OR
        last = "op";
        continue;
      }
      return true; // command pipe (output or input)
    }
    if (ch === ">") {
      if (printCtx && printDepth === 0) return true; // print/printf file-write redirection
      last = "op"; // a comparison, including one nested in print (...)
      continue;
    }
    if (ch === "@") return true; // gawk coproc
    if (ch === "/") {
      if (AWK_REGEX_CONTEXT.has(last)) {
        const end = skipAwkQuoted(text, i, "/");
        if (end < 0) return false; // unterminated regex: unparseable
        i = end - 1; // do not skip the operator immediately after a regex
        last = "value";
      } else {
        last = "op"; // division
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1;
      const word = text.slice(i, j);
      if (word === "system") {
        let k = j;
        while (k < text.length && text[k] === " ") k += 1;
        if (text[k] === "(") return true;
      }
      if (word === "coproc") return true; // gawk coproc keyword
      if (word === "print" || word === "printf") {
        printCtx = true;
        printDepth = 0;
        last = word; // a regex may directly follow print/printf
      } else {
        last = AWK_KEYWORDS.has(word) ? word : "ident";
      }
      i = j - 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j += 1;
      i = j - 1;
      last = "num";
      continue;
    }
    if (ch === ")") {
      if (printCtx && printDepth > 0) printDepth -= 1;
      last = "value";
    } else if (ch === "]" || ch === "$") last = "value";
    else if (ch === "(") {
      if (printCtx) printDepth += 1;
      last = "(";
    } else if (ch === "{" || ch === "}") {
      last = ch;
      printCtx = false; // statement boundary
      printDepth = 0;
    } else if (ch === ";" || ch === "\n" || ch === "\r") {
      printCtx = false; // statement boundary (including after a comment)
      printDepth = 0;
      last = ";";
    }
    // else: , : ? = < + - * % ! & ~ . and anything else
    else last = "op";
  }
  return false;
}

/** Skip a quoted span (awk string literal or regex literal) starting at
 *  the opening quote; backslash escapes the next character. Returns the
 *  index just past the closing quote, or -1 when unterminated. */
function skipAwkQuoted(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i += 1;
    } else if (text[i] === quote) {
      return i + 1;
    }
  }
  return -1;
}

/**
 * dangerous_tool "For this Session" recall: is this one SEGMENT an explicit
 * "For this Session" approval? Only a session-scope "allow" matches. Entries
 * created by this approval carry an exact-command marker and therefore match
 * only the identical command; genuine user-configured session prefixes keep
 * their normal word-boundary behavior. "deny"/"ask" never recall (they still
 * block or prompt), and a segment with no policy opinion — e.g. an
 * allowlisted-but-never-approved command — does NOT recall, so only commands
 * the user approved "For this Session" run un-prompted. The caller splits
 * the command into segments FIRST, so this
 * only ever sees one command: `X && <tail>` is two segments and an
 * unapproved <tail> fails here, keeping the escape channel no looser than
 * the bash gate.
 */
export function recallCoversSegment(
  segment: string,
  prefixPolicy: (segment: string) => PrefixPolicyResult | null,
): boolean {
  const pp = prefixPolicy(segment);
  if (!pp || pp.policy === null) return false;
  if (pp.policy === "deny") return false; // blocked upstream; fail closed
  if (pp.policy === "ask") return false; // "ask" still means prompt
  return pp.policy === "allow" && pp.source === "session";
}

function scopeBaseReason(
  scope: SegmentClass,
  segment?: string,
  boundaryNote?: string | null,
): string {
  if (boundaryNote)
    return `bash whitelist: pre-approved command "${segment}" ${boundaryNote} — pre-approval covers in-workspace use only (approve once, /allow the exact prefix, or keep it inside the workspace)`;
  switch (scope) {
    case "python":
      return `python sandbox policy: segment "${segment}" would run python code, which is not pre-approved by policy`;
    case "typescript":
      return `typescript sandbox policy: segment "${segment}" would run the TS toolchain, which is not pre-approved by policy`;
    default:
      if (segment && isAwkCommand(segment) && awkProgramUnsafe(segment))
        return `bash whitelist: awk program in "${segment}" performs an unsafe operation (system(), a command pipe, coproc, print/printf file-write redirection, or an uninspectable program form), which is not pre-approved`;
      return `bash whitelist: "${segment}" is not in SAFE_PREFIXES`;
  }
}

/** An ask decision produced by a per-prefix `ask` policy (not a sandbox
 *  scope): the segment matches a prefix set to "ask" in
 *  little_coder.security.prefixes (or the session blanket). */
function prefixAskDecision(
  segment: string,
  pp: PrefixPolicyResult,
): BashGateDecision {
  return {
    kind: "ask",
    scope: "dangerous",
    segment,
    reason: `security prefix policy: segment "${segment}" matches prefix "${pp.prefix ?? ""}" with policy "ask"`,
  };
}

function policyDecision(
  scope: SandboxScope,
  policies: SandboxPolicies,
  baseReason: string,
  segment?: string,
): BashGateDecision {
  const policy = policies[scope];
  if (policy === "allow")
    return scope === "dangerous"
      ? { kind: "allow", reason: "", dangerousAutoAllow: true }
      : { kind: "allow", reason: "" };
  if (policy === "ask")
    return { kind: "ask", reason: baseReason, scope, segment };
  return {
    kind: "block",
    reason: `${baseReason}. ${ADVISORY_SUFFIX}`,
    scope,
    segment,
  };
}

/** True only for an unquoted heredoc operator (not a here-string). */
function hasHeredocOperator(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  let escaped = false;
  let comment = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (comment) {
      if (ch === "\n") comment = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (quote !== "'" || ansiC) escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        ansiC = false;
      }
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      quote = "'";
      ansiC = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /[ \t;&|()]/.test(command[i - 1]))) {
      comment = true;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<")
      return true;
  }
  // An unterminated quote is left to the native malformed-input path. Treat
  // it as heredoc-like here so this compatibility strip cannot desync it.
  return quote !== null || escaped;
}

/**
 * Compatibility scanning view for callers that only need the safe stderr dup
 * removed. Execution retains the ORIGINAL command. The native bash scanner
 * parses every remaining redirection operator and complete target word, so
 * this strip must never change which word is a command or a file target.
 *
 * Only an IO_NUMBER `2` introducing `2>&1` is removed. In particular, the
 * `2` in `cat2>&1` belongs to the command name, and the `2` in
 * `foo2>&1/../../OUTSIDE` belongs to the preceding argument; neither is an
 * IO_NUMBER redirect. A following non-digit makes bash's fd-specific target
 * ambiguous (so it creates no file); a digit continues the fd number and is
 * left for the native scanner. ANSI-C escaped apostrophes are rewritten only
 * in this scanning view so the ordinary quote lexer cannot hide a redirect.
 * Heredoc bodies remain untouched; an ANSI-C/heredoc command with another
 * redirection fails closed rather than risking body/delimiter desync.
 */
export function stripSafeStderrRedirects(command: string): string {
  if (hasHeredocOperator(command)) {
    // Do not rewrite heredoc bodies: their lines must retain bash's exact
    // terminator behavior. ANSI-C quotes in a command line can otherwise
    // hide a following redirect from the ordinary quote lexer, so fail closed
    // when such a command also has a non-heredoc redirection.
    const withoutHeredocOperators = command.replace(/<<(?![<])-?/g, "");
    if (command.includes("$'") && /[<>]/.test(withoutHeredocOperators))
      return `&& ${command}`;
    return command;
  }

  let out = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const wordStart = (index: number): boolean => {
    if (index === 0) return true;
    return /[ \t\n;&|()]/.test(command[index - 1]);
  };
  const fdDupPrefix = (index: number): boolean => {
    if (!command.startsWith(">&1", index + 1) || !wordStart(index))
      return false;
    const next = command[index + 4];
    return next === undefined || !/[0-9]/.test(next);
  };
  // Bash ANSI-C quotes ($'...') let backslash escape a single quote, while
  // the scanner's ordinary single-quote lexer does not. Rewrite escaped
  // apostrophes to bash's ordinary quote-escape idiom ('\'') in the scanning
  // view. This keeps quoted operators inert without changing execution text.
  const appendAnsiCQuote = (start: number): number => {
    out += "$'";
    let i = start + 2;
    while (i < command.length) {
      const ch = command[i];
      if (ch === "'") {
        out += ch;
        return i + 1;
      }
      if (ch === "\\") {
        const next = command[i + 1];
        if (next === "'") {
          out += "'\\''";
          i += 2;
        } else {
          out += ch;
          if (next !== undefined) out += next;
          i += next === undefined ? 1 : 2;
        }
        continue;
      }
      out += ch;
      i += 1;
    }
    return i;
  };

  for (let i = 0; i < command.length;) {
    const ch = command[i];
    if (escaped) {
      out += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      if (quote !== "'") escaped = true;
      i += 1;
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      i = appendAnsiCQuote(i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "2" && fdDupPrefix(i)) {
      // Remove the separator whitespace as well, retaining the old helper's
      // convenient `printf ok 2>&1` -> `printf ok` behavior. If a non-digit
      // target suffix follows, keep a word boundary so it cannot be merged
      // into the preceding command or argument.
      out = out.replace(/[ \t]+$/, "");
      i += 4; // `2`, `>`, `&`, `1`
      const next = command[i];
      if (next !== undefined && !/[ \t\n;&|<>()]/.test(next)) out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Replace a legitimate find `-exec … \;` terminator with the scanner-
 *  invisible sentinel — but ONLY for a single, well-formed `find` command
 *  whose only shell metacharacters are those exec terminators. The shared
 *  bash scanner deliberately forbids an escaped `;` for EVERY command (an
 *  anti-separator-smuggling guard), so the gate can't otherwise see
 *  `find … -exec … \;` at all. After swapping outside-quote `\;` → sentinel
 *  we REQUIRE the result to scan as exactly one `find` segment; anything
 *  else (a real `;`/`&&`/`|`, a second command, a non-find head, an escaped
 *  `\&` the scanner still forbids, `$(…`…) falls back to the ORIGINAL string,
 *  so the scanner's guard keeps applying unchanged. The sentinel is undone
 *  (desentinel) before anything reaches the user. */
function normalizeFindExecTerminators(command: string): {
  command: string;
  used: boolean;
} {
  if (!command.includes("\\;")) return { command, used: false };
  // Swap only OUTSIDE-QUOTE backslash-`;` for the sentinel; a `\;` inside
  // quotes is literal data (bash keeps it), not a find terminator.
  let out = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (!quote && command[i + 1] === ";") {
        out += FIND_EXEC_SENTINEL; // a legitimate find -exec terminator
        i++;
        continue;
      }
      out += ch;
      if (quote !== "'") escaped = true; // a backslash is literal in single quotes
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  // Carve out ONLY when the swapped string scans as a single find segment.
  const scan = scanBashSegmentsDetailed(out);
  const singleFind =
    scan.kind === "segments" &&
    scan.segments.length === 1 &&
    isFindCommand(scan.segments[0].trim());
  if (!singleFind) return { command, used: false };
  return { command: out, used: true };
}

/** Undo the sentinel in any user-visible field of a decision. */
function desentinel(decision: BashGateDecision): BashGateDecision {
  let out = decision;
  if (out.segment?.includes(FIND_EXEC_SENTINEL))
    out = {
      ...out,
      segment: out.segment.replaceAll(FIND_EXEC_SENTINEL, "\\;"),
    };
  if (out.reason?.includes(FIND_EXEC_SENTINEL))
    out = {
      ...out,
      reason: out.reason.replaceAll(FIND_EXEC_SENTINEL, "\\;"),
    };
  return out;
}

/**
 * Resolve through the shared policy implementation. In particular, the
 * shared resolver owns the exact-command allow overlay and the distinction
 * between marked allow entries (exact-only) and marked ask/deny entries
 * (ordinary siblings retain their strict policy). The optional blanket
 * switch is only for exact-approval scans; it must not strip exact markers
 * or otherwise tighten sibling policies a second time.
 */
export function prefixPolicyForSources(
  segment: string,
  sources: SecurityPrefixSources,
  includeSessionBlanket = true,
): PrefixPolicyResult {
  if (includeSessionBlanket)
    return effectivePrefixPolicyForSources(segment, sources);

  const session = sources.session as unknown;
  if (!session) return effectivePrefixPolicyForSources(segment, sources);
  const sessionScope: SecuritySessionPrefixScope =
    typeof session === "string"
      ? {
          blanket: null,
          entries: new Map<string, "allow" | "deny" | "ask">(),
        }
      : {
          ...(session as SecuritySessionPrefixScope),
          blanket: null,
        };
  return effectivePrefixPolicyForSources(segment, {
    ...sources,
    session: sessionScope,
  });
}

export function isExactSessionApproval(
  approval: PrefixPolicyResult | null | undefined,
): boolean {
  return (
    approval?.policy === "allow" &&
    approval.source === "session" &&
    approval.exact === true
  );
}

/** Scan an exact approval with the same redirect/find view as the gate. */
export function scanExactApprovalCommand(command: string) {
  // Redirections are parsed by the native scanner on the original command.
  // In particular, do not erase a literal `2>&1` from a command name or from
  // a longer redirection target before that structural parse.
  const withoutRedirects = stripSafeStderrRedirects(command);
  const normalized = command.includes("\\;")
    ? normalizeFindExecTerminators(withoutRedirects)
    : { command: withoutRedirects, used: false };
  return scanBashSegmentsDetailed(normalized.command);
}

/**
 * An exact session approval belongs to the complete raw command.  Check it
 * before redirect stripping or shell segmentation: otherwise a stored chain
 * such as `sleep 0 && sleep 0`, or a command ending in `2>&1`, can never
 * match its own approval.  The scan preserves structural and per-segment
 * policy decisions and also classifies the command for dangerous-call
 * bookkeeping; a clean exact approval is the allow decision.
 */
function exactSessionApprovalDecision(
  command: string,
  prefixes: readonly string[],
  policies: SandboxPolicies,
  cwd: string | undefined,
  prefixPolicy?: (segment: string) => PrefixPolicyResult | null,
): BashGateDecision | null {
  const approval = prefixPolicy?.(command) ?? null;
  if (!isExactSessionApproval(approval)) return null;

  const scan = scanExactApprovalCommand(command);
  // Forbidden or malformed shell forms retain the ordinary evaluator's
  // structural deny/ask behavior; an exact approval must not bypass it.
  if (scan.kind !== "segments" || scan.segments.length === 0) return null;
  let dangerousAutoAllow = false;
  for (const segment of scan.segments) {
    const pp = prefixPolicy?.(segment) ?? null;
    // Keep the existing strictest-policy behavior for other segments. A
    // full-command approval must not silently erase a deny or an ask
    // attached to one of the chain's individual commands.
    if (pp?.policy === "deny" || pp?.policy === "ask") return null;
    // As in the per-segment path, an exact dangerous-tool approval does
    // not turn a python/typescript ask or deny into an allow. Fall through
    // to the ordinary evaluator in that case; dangerous-scope approvals
    // continue below and become an auto-allow.
    const cls = classifySegment(segment, prefixes, policies, { cwd });
    if (
      (cls === "python" && policies.python !== "allow") ||
      (cls === "typescript" && policies.typescript !== "allow")
    )
      return null;
    // Classify without the exact approval's explicit-allow overlay so
    // risky allowlisted forms (for example find -exec rm) still produce
    // the dangerous-call bookkeeping marker.
    if (cls === "dangerous") dangerousAutoAllow = true;
  }
  return {
    kind: "allow",
    reason: "",
    ...(dangerousAutoAllow ? { dangerousAutoAllow: true } : {}),
  };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Fail closed for cd syntax that the plain-path chain parser cannot prove. */
function unsupportedCdChainDecision(
  cdHead: string,
  policies: SandboxPolicies,
): BashGateDecision {
  return policyDecision(
    "dangerous",
    policies.dangerous === "allow"
      ? { ...policies, dangerous: "ask" }
      : policies,
    "bash whitelist: cd chain contains quoting, expansion, or redirection syntax that cannot be resolved safely",
    cdHead,
  );
}

/** Combine the cd head and its remainder without dropping a stricter result. */
function mergeCdChainDecisions(
  cdDecision: BashGateDecision,
  remainderDecision: BashGateDecision,
): BashGateDecision {
  // Prefer the remainder's more specific path/command failure when both
  // sides reject; the cd decision still rejects a safe remainder when the
  // target itself is outside the workspace.
  if (remainderDecision.kind === "block") return remainderDecision;
  if (cdDecision.kind === "block") return cdDecision;
  if (remainderDecision.kind === "ask") return remainderDecision;
  if (cdDecision.kind === "ask") return cdDecision;
  return {
    kind: "allow",
    reason: "",
    ...(cdDecision.dangerousAutoAllow || remainderDecision.dangerousAutoAllow
      ? { dangerousAutoAllow: true }
      : {}),
    ...(cdDecision.tmpDeleteAutoAllow || remainderDecision.tmpDeleteAutoAllow
      ? { tmpDeleteAutoAllow: true }
      : {}),
  };
}

export function evaluateBashGated(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  policies: SandboxPolicies = DEFAULT_SANDBOX_POLICIES,
  cwd?: string,
  prefixPolicy?: (segment: string) => PrefixPolicyResult | null,
  // Internal recursion guard: the cd head itself must not be re-parsed as a
  // leading chain while its remainder is being evaluated.
  skipLeadingCdChain = false,
  // Bash updates OLDPWD after each cd in a chain.
  oldPwd: string | null = process.env.OLDPWD ?? null,
  // Internal: the original workspace root for validating later cd targets.
  workspaceRoot?: string,
): BashGateDecision {
  const c = (command ?? "").trim();
  const exactApproval = exactSessionApprovalDecision(
    c,
    prefixes,
    policies,
    cwd,
    prefixPolicy,
  );
  if (exactApproval) return exactApproval;
  if (c.includes("\\;")) {
    const norm = normalizeFindExecTerminators(c);
    if (norm.used)
      return desentinel(
        evaluateBashGatedRaw(
          norm.command,
          prefixes,
          policies,
          cwd,
          prefixPolicy,
          skipLeadingCdChain,
          oldPwd,
          workspaceRoot,
        ),
      );
  }
  return evaluateBashGatedRaw(
    command,
    prefixes,
    policies,
    cwd,
    prefixPolicy,
    skipLeadingCdChain,
    oldPwd,
    workspaceRoot,
  );
}

function evaluateBashGatedRaw(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  policies: SandboxPolicies = DEFAULT_SANDBOX_POLICIES,
  cwd?: string,
  prefixPolicy?: (segment: string) => PrefixPolicyResult | null,
  skipLeadingCdChain = false,
  oldPwd: string | null = process.env.OLDPWD ?? null,
  workspaceRoot?: string,
): BashGateDecision {
  const c = (command ?? "").trim();
  // A leading cd changes the directory used to inspect its remainder. Keep
  // the resolved target (including symlink resolution), rather than the
  // original cwd. A target outside the workspace still goes through the
  // ordinary dangerous-scope decision for the cd head; its remainder is
  // independently checked against the new directory.
  if (!skipLeadingCdChain && cwd && /^cd(\s|$)/.test(c)) {
    const cdWorkspaceRoot = resolveWorkspacePath(".", workspaceRoot ?? cwd);
    const previousCwd = resolveWorkspacePath(".", cwd);
    const cdHead = c.split(/\s*(?:&&|;|\n)/)[0];
    // The plain-path chain parser deliberately excludes these metacharacters.
    // Do not let a failed remainder parse turn into an empty-remainder allow.
    if (/["'\\`$()]/.test(cdHead))
      return unsupportedCdChainDecision(cdHead, policies);
    const cdSegments = scanBashSegments(cdHead);
    const resolvedCdTarget = resolveCdTarget(c, cwd, oldPwd);
    if (
      cdSegments !== null &&
      cdSegments.length === 1 &&
      resolvedCdTarget !== null
    ) {
      const chain = stripLeadingCdChain(c);
      if (chain === null) return unsupportedCdChainDecision(cdHead, policies);
      const remainder = chain.text;
      // For ;/newline chains a failed cd leaves both cwd and OLDPWD
      // unchanged. For && chains the remainder is skipped on failure, so
      // validating against the prospective target remains conservative.
      const cdSucceeded =
        chain.separator === "&&" ||
        chain.separator === null ||
        isDirectory(resolvedCdTarget);
      const remainderCwd = cdSucceeded ? resolvedCdTarget : previousCwd;
      const remainderOldPwd = cdSucceeded ? previousCwd : oldPwd;
      if (isWithinWorkspace(cdWorkspaceRoot, resolvedCdTarget)) {
        if (remainder.trim() === "") return { kind: "allow", reason: "" };
        return evaluateBashGated(
          remainder,
          prefixes,
          policies,
          remainderCwd,
          prefixPolicy,
          false,
          remainderOldPwd,
          cdWorkspaceRoot,
        );
      }

      const cdDecision = evaluateBashGated(
        cdHead,
        prefixes,
        policies,
        cwd,
        prefixPolicy,
        true,
        oldPwd,
        cdWorkspaceRoot,
      );
      if (remainder.trim() === "") return cdDecision;
      const remainderDecision = evaluateBashGated(
        remainder,
        prefixes,
        policies,
        remainderCwd,
        prefixPolicy,
        false,
        remainderOldPwd,
        cdWorkspaceRoot,
      );
      return mergeCdChainDecisions(cdDecision, remainderDecision);
    }
  }

  // Strip only structurally identified IO_NUMBER stderr dups. The native
  // scanner then parses every remaining redirection and validates its actual
  // target; embedded literals such as `cat2>&1` and `foo2>&1/...` stay intact.
  const withoutStderrRedirect = stripSafeStderrRedirects(command ?? "");
  const scan = scanBashSegmentsDetailed(withoutStderrRedirect);
  if (scan.kind === "forbidden") {
    // Name the offending operator instead of blaming the first command
    // (e.g. "cargo clippy ... || echo none" must not report on "cargo").
    // The operator violation is structural, so it always falls under the
    // catch-all "dangerous" scope.
    return policyDecision(
      "dangerous",
      policies,
      `bash whitelist: shell operator "${scan.operator}" is not allowed in pre-approved bash commands`,
    );
  }
  if (scan.kind === "malformed" || scan.segments.length === 0) {
    return policyDecision(
      "dangerous",
      policies,
      "bash whitelist: command is empty or has an empty segment after a shell operator",
    );
  }
  let firstAsk: BashGateDecision | null = null;
  // True when any segment was allowed BY POLICY under the dangerous
  // scope (dangerous: allow) — carried onto the final allow decision for
  // the dangerous-call flagging (see recordDangerousCall call sites).
  let dangerousAutoAllow = false;
  let tmpDeleteAutoAllow = false;
  for (const segment of scan.segments) {
    // Per-segment PREFIX policy (little_coder.security.prefixes + the
    // session blanket), resolved ONCE per decision batch by the caller.
    // `deny` blocks immediately — checked FIRST, so it beats even the
    // unconditional non-TS diagnostic shortcut; `ask` downgrades an
    // allowlist-safe or scope-allow result to a prompt (the first such
    // segment wins the ask, like any other ask decision); `allow` is
    // neutral (the scope decision already produced the allow). A
    // scope-policy block still wins over any ask — blocks return
    // immediately and only the first ask is collected.
    const pp = prefixPolicy?.(segment) ?? null;
    if (pp?.policy === "deny") {
      return {
        kind: "block",
        scope: "dangerous",
        segment,
        reason:
          `security prefix policy: segment "${segment}" matches prefix "${pp.prefix ?? ""}" with policy "deny". ` +
          ADVISORY_SUFFIX,
      };
    }
    // The boundary inspection runs whenever NO explicit `allow` prefix
    // policy covers the segment (see classifySegment / scopeBaseReason).
    const cls = classifySegment(segment, prefixes, policies, {
      cwd,
      workspaceCwd: workspaceRoot ?? cwd,
      explicitAllow: pp?.policy === "allow",
    });
    // A dangerous_tool session approval is an exact, explicit escape from
    // the off-allowlist dangerous scope. Exact entries are deliberately
    // omitted from `safePrefixes` (extra arguments must not inherit it), so
    // recognize the exact match here and allow just this command.
    if (pp?.policy === "allow" && pp.source === "session" && pp.exact) {
      if (cls === "dangerous") {
        // This segment was explicitly approved for the session.  Carry the
        // auto-allow marker onto the final decision so the bash tool_call
        // path records the recall just like dangerous_tool does.
        dangerousAutoAllow = true;
        continue;
      }
    }
    // A recursive delete whose operands are all provably below /tmp is safe
    // to pre-approve even when the dangerous scope's interactive policy is
    // `ask`. Keep `deny` and an explicit prefix `ask` authoritative. The
    // sentinel is the gate's internal representation of find's `\\;`.
    const pureTmpDelete =
      cls === "dangerous" &&
      (policies.dangerous === "ask" || policies.dangerous === "allow") &&
      pp?.policy !== "ask" &&
      isPureTmpDeletion(segment.replaceAll(FIND_EXEC_SENTINEL, "\\;"));
    if (pureTmpDelete) {
      dangerousAutoAllow = true;
      // Manual mode still requires an explicit policy allow; remember that
      // this allow came from the /tmp exception rather than dangerous=allow.
      if (policies.dangerous === "ask") tmpDeleteAutoAllow = true;
      continue;
    }
    if (cls === "safe") {
      if (pp?.policy === "ask" && !firstAsk)
        firstAsk = prefixAskDecision(segment, pp);
      continue;
    }
    const boundaryNote =
      pp?.policy === "allow"
        ? null
        : (safePrefixBoundaryNote(segment, cwd, 0, workspaceRoot ?? cwd) ??
          null);
    const decision = policyDecision(
      cls,
      policies,
      scopeBaseReason(cls, segment, boundaryNote),
      segment,
    );
    if (decision.kind === "block") return decision;
    if (decision.kind === "ask") {
      if (!firstAsk) firstAsk = decision;
      continue;
    }
    // scope allow — an `ask` prefix policy still downgrades it to a prompt.
    if (decision.dangerousAutoAllow) dangerousAutoAllow = true;
    if (pp?.policy === "ask" && !firstAsk)
      firstAsk = prefixAskDecision(segment, pp);
  }
  if (firstAsk) return firstAsk;
  return dangerousAutoAllow
    ? {
        kind: "allow",
        reason: "",
        dangerousAutoAllow: true,
        ...(tmpDeleteAutoAllow ? { tmpDeleteAutoAllow: true } : {}),
      }
    : { kind: "allow", reason: "" };
}

export function isSafeBash(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  cwd?: string,
): boolean {
  // Classic allowlist view (see CLASSIC_GATE_POLICIES): allow vs block,
  // independent of the interactive (ask-default) policies.
  return (
    evaluateBashGated(command, prefixes, CLASSIC_GATE_POLICIES, cwd).kind ===
    "allow"
  );
}

export function bashBlockReason(
  command: string,
  prefixes: readonly string[] = getSafePrefixes(),
  cwd?: string,
): string | null {
  const result = evaluateBashGated(
    command,
    prefixes,
    CLASSIC_GATE_POLICIES,
    cwd,
  );
  return result.kind === "allow" ? null : result.reason;
}

export function getPermissionMode(): "auto" | "accept-all" | "manual" {
  const v = process.env.LITTLE_CODER_PERMISSION_MODE;
  if (v === "accept-all" || v === "manual") return v;
  return "auto";
}
