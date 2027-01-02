// Permission policy: safe-prefix boundary inspection, sandbox resolution,
// segment classification, exact-session recall, and bash gate decisions.

import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  bashArithmeticMayMutate,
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
  FIND_EXEC_SENTINEL,
  FIND_VALUE_VERBS,
  isExecTerminator,
} from "../_shared/find-exec.ts";
import { isPureTmpDeletion } from "../_shared/tmp-delete.ts";
import {
  effectivePrefixPolicyForSources,
  type PrefixPolicyResult,
  type SecurityPrefixSources,
  type SecuritySessionPrefixScope,
} from "../_shared/security-policy.mjs";
import { getSafePrefixes, normalizeAllowPrefix } from "./allowlist.ts";
import {
  isNonTsDiagnosticCommand,
  isTypescriptDiagnosticCommand,
  matchesSafePrefix,
  normalizeCargoCommand,
} from "./command-patterns.ts";
import {
  createWorkspaceDecisionContext,
  expandCdPath,
  isGuardedSecretPath,
  resolveCdTarget,
  isTrustedToolTempFilePath,
  isWithinDefaultAllowedTmp,
  isWithinUserSkillsRoot,
  isWithinWorkspace,
  resolveWorkspacePath,
  type WorkspaceDecisionContext,
} from "./workspace.ts";
import {
  appendShellStateValue,
  expandShellSegment,
  getShellVariable,
  hasLiteralParameterExpansion,
  hasQuotedTildeExpansion,
  withoutPathVariableExpansion,
  withoutQuotedTildeExpansion,
  cloneShellVariables,
  setShellVariable,
  shellWordGlobsAreLiteral,
  type ShellExpansionBudget,
  type ShellVariables,
  type ShellWord,
  type ShellRedirect,
} from "./path-expansion.ts";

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

type LongOperand = "none" | "required" | "optional";
type LongBehavior =
  "boolean" | "value" | "path" | "script" | "pattern" | "bail";
interface LongOptionSpec {
  name: string;
  operand: LongOperand;
  behavior: LongBehavior;
}
interface LongOptionResolution {
  status: "known" | "unknown" | "ambiguous";
  name: string;
  inline: string | null;
  hasEquals: boolean;
  option?: LongOptionSpec;
}

const longOption = (
  name: string,
  operand: LongOperand = "none",
  behavior: LongBehavior = "boolean",
): LongOptionSpec => ({ name, operand, behavior });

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
  python: { scriptFirst: true, codeShort: "c", valueShort: "m" },
  python3: { scriptFirst: true, codeShort: "c", valueShort: "m" },
  node: { scriptFirst: true, codeShort: "e", valueLong: ["--eval"] },
  ruby: { scriptFirst: true, codeShort: "e" },
  perl: { scriptFirst: true, codeShort: "e" },
  pytest: {},
  tsc: { pathValueShort: "p", pathValueLong: ["--project"] },
  jest: { skipPositional: true },
};

// GNU getopt_long accepts an unambiguous prefix of a long option.  Keep the
// option vocabulary next to the argument specs so abbreviations resolve to
// the same operand role as the spelled-out option.  Options not listed here
// still have the legacy boolean treatment when written without '='; an
// unknown option with an inline value always fails closed.
const CP_LONG_OPTIONS: readonly LongOptionSpec[] = [
  longOption("--backup", "optional", "value"),
  longOption("--suffix", "required", "value"),
  longOption("--target-directory", "required", "path"),
  longOption("--no-target-directory"),
  longOption("--force"),
  longOption("--interactive"),
  longOption("--verbose"),
  longOption("--parents"),
  longOption("--remove-destination"),
  longOption("--update", "optional", "value"),
  longOption("--reflink", "optional", "value"),
  longOption("--sparse", "optional", "value"),
  longOption("--preserve", "optional", "value"),
  longOption("--no-preserve", "optional", "value"),
];

const GREP_LONG_OPTIONS: readonly LongOptionSpec[] = [
  longOption("--regexp", "required", "pattern"),
  longOption("--file", "required", "path"),
  longOption("--exclude-from", "required", "path"),
  longOption("--include", "required", "value"),
  longOption("--exclude", "required", "value"),
  longOption("--exclude-dir", "required", "value"),
  longOption("--recursive"),
  longOption("--dereference-recurse"),
  longOption("--no-messages"),
  longOption("--quiet"),
  longOption("--silent"),
  longOption("--ignore-case"),
  longOption("--ignore-file"),
  longOption("--line-number"),
  longOption("--with-filename"),
  longOption("--no-filename"),
  longOption("--label", "required", "value"),
  longOption("--binary-files", "required", "value"),
  longOption("--devices", "required", "value"),
  longOption("--directories", "required", "value"),
  longOption("--exclude-from", "required", "path"),
  longOption("--help"),
  longOption("--version"),
];

const COMMAND_LONG_OPTIONS: Record<string, readonly LongOptionSpec[]> = {
  sed: [
    longOption("--quiet"),
    longOption("--silent"),
    longOption("--debug"),
    longOption("--expression", "required", "script"),
    longOption("--file", "required", "bail"),
    longOption("--follow-symlinks", "none", "bail"),
    longOption("--in-place", "optional", "bail"),
    longOption("--line-length", "required", "value"),
    longOption("--posix"),
    longOption("--regexp-extended"),
    longOption("--separate"),
    longOption("--sandbox"),
    longOption("--unbuffered"),
    longOption("--null-data"),
    longOption("--help"),
    longOption("--version"),
  ],
  cp: CP_LONG_OPTIONS,
  mv: CP_LONG_OPTIONS,
  sort: [
    longOption("--output", "required", "bail"),
    longOption("--temporary-directory", "required", "path"),
    longOption("--key", "required", "value"),
    longOption("--field-separator", "required", "value"),
    longOption("--random-source", "required", "path"),
    longOption("--compress-program", "required", "bail"),
    longOption("--batch-size", "required", "value"),
    longOption("--parallel", "required", "value"),
    longOption("--mode", "required", "value"),
    longOption("--debug"),
    longOption("--dictionary-order"),
    longOption("--ignore-case"),
    longOption("--mergesort"),
    longOption("--numeric-sort"),
    longOption("--reverse"),
    longOption("--stable"),
    longOption("--unique"),
    longOption("--zero-terminated"),
    longOption("--check", "optional", "value"),
    longOption("--help"),
    longOption("--version"),
  ],
  grep: GREP_LONG_OPTIONS,
  rg: [
    ...GREP_LONG_OPTIONS,
    longOption("--glob", "required", "value"),
    longOption("--type", "required", "value"),
    longOption("--threads", "required", "value"),
    longOption("--hidden"),
    longOption("--no-hidden"),
    longOption("--no-ignore"),
    longOption("--pre-tool", "required", "bail"),
  ],
  awk: [
    longOption("--file", "required", "bail"),
    longOption("--assign", "required", "value"),
    longOption("--field-separator", "required", "value"),
    longOption("--source", "required", "value"),
    longOption("--exec", "required", "bail"),
    longOption("--lint", "optional", "value"),
    longOption("--posix"),
    longOption("--help"),
    longOption("--version"),
  ],
  fd: [
    longOption("--exec", "required", "bail"),
    longOption("--exec-batch", "required", "bail"),
    longOption("--glob"),
    longOption("--hidden"),
    longOption("--no-hidden"),
    longOption("--follow"),
    longOption("--full-path"),
    longOption("--ignore-case"),
    longOption("--help"),
    longOption("--version"),
  ],
};

const GLOBAL_LONG_OPTIONS: readonly LongOptionSpec[] = [
  longOption("--pre", "required", "bail"),
  longOption("--in-place", "optional", "bail"),
  longOption("--insert", "required", "bail"),
];

const longOptionCache = new Map<string, ReadonlyMap<string, LongOptionSpec>>();

function longOptionsFor(
  cmd: string,
  spec: PrefixArgSpec,
): ReadonlyMap<string, LongOptionSpec> {
  const cached = longOptionCache.get(cmd);
  if (cached) return cached;
  const options = new Map<string, LongOptionSpec>();
  const add = (option: LongOptionSpec) => options.set(option.name, option);
  for (const name of spec.valueLong ?? [])
    add(longOption(name, "required", "value"));
  for (const name of spec.pathValueLong ?? [])
    add(longOption(name, "required", "path"));
  for (const name of spec.bailLong ?? [])
    add(longOption(name, "required", "bail"));
  if (spec.patternFlag?.startsWith("--"))
    add(longOption(spec.patternFlag, "required", "pattern"));
  for (const option of COMMAND_LONG_OPTIONS[cmd] ?? []) add(option);
  longOptionCache.set(cmd, options);
  return options;
}

function resolveLongOption(
  cmd: string,
  spec: PrefixArgSpec,
  token: string,
): LongOptionResolution {
  const equal = token.indexOf("=");
  const name = equal >= 0 ? token.slice(0, equal) : token;
  const inline = equal >= 0 ? token.slice(equal + 1) : null;
  const options = longOptionsFor(cmd, spec);
  // Exact global bail flags retain their historical command-independent
  // behavior.  They do not otherwise pollute command-specific abbreviations:
  // for example, cp has --interactive but not --insert, so --i is not
  // ambiguous merely because the legacy global --insert exists.
  const exactGlobal = GLOBAL_LONG_OPTIONS.find(
    (option) => option.name === name,
  );
  if (exactGlobal)
    return {
      status: "known",
      name,
      inline,
      hasEquals: equal >= 0,
      option: exactGlobal,
    };
  const exact = options.get(name);
  if (exact)
    return {
      status: "known",
      name,
      inline,
      hasEquals: equal >= 0,
      option: exact,
    };
  const matches = [...options.values()].filter((option) =>
    option.name.startsWith(name),
  );
  if (matches.length === 1)
    return {
      status: "known",
      name: matches[0].name,
      inline,
      hasEquals: equal >= 0,
      option: matches[0],
    };
  if (matches.length > 1)
    return { status: "ambiguous", name, inline, hasEquals: equal >= 0 };
  const globalMatches = GLOBAL_LONG_OPTIONS.filter((option) =>
    option.name.startsWith(name),
  );
  if (globalMatches.length === 1)
    return {
      status: "known",
      name: globalMatches[0].name,
      inline,
      hasEquals: equal >= 0,
      option: globalMatches[0],
    };
  return {
    status: globalMatches.length > 1 ? "ambiguous" : "unknown",
    name,
    inline,
    hasEquals: equal >= 0,
  };
}

/** GNU sed's e/r/w commands run programs / read+write arbitrary files.
 *  They appear at command start (optionally after an address); fail closed
 *  on any occurrence (a rare false prompt on a string literal is the
 *  accepted trade-off — same spirit as the awk program inspection). */
const SED_UNSAFE_REASON =
  'contains a sed "e"/"r"/"w" command (program execution / arbitrary file I/O)';

interface SedScriptAnalysis {
  unsafe: boolean;
  /** Shell programs passed to sed's e command. */
  execCommands: string[];
  /** The program cannot be inspected precisely enough to prove ln absent. */
  uncertain: boolean;
}

// An address is optional before a sed command.  Keep the expression in one
// place: attached commands (etouch, wFILE, rFILE) and e(...) must be recognized
// just like the whitespace-separated spelling.
const SED_ADDRESS_SOURCE =
  "(?:(?:/(?:\\\\.|[^/\\\\])*/|%(?:\\\\.|[^%\\\\])*%|\\$[0-9]*|[0-9]+(?::[0-9]+)?))[IM]*";
const SED_COMMAND_SOURCE = `(^|[;&\\r\\n{}])([ \\t]*)(?:${SED_ADDRESS_SOURCE}(?:[ \\t]*,[ \\t]*${SED_ADDRESS_SOURCE})?(?:[ \\t]*~[0-9]+)?[ \\t]*!?[ \\t]*)?([rew])`;
// GNU sed's s///e flag also executes the replacement as a shell program.
// Locate substitution commands at sed command boundaries, then parse the
// two delimited fields ourselves.  A regular expression cannot do this
// reliably: replacements may contain whitespace and the delimiter may be
// '#', '|', '&', or another punctuation character.
const SED_SUBSTITUTION_START_SOURCE = `(^|[;&\\r\\n{}])([ \\t]*)(?:${SED_ADDRESS_SOURCE}(?:[ \\t]*,[ \\t]*${SED_ADDRESS_SOURCE})?(?:[ \\t]*~[0-9]+)?[ \\t]*!?[ \\t]*)?s([\\s\\S])?`;

interface SedDelimitedPart {
  value: string;
  end: number;
  ok: boolean;
}

function readSedDelimitedPart(
  script: string,
  start: number,
  delimiter: string,
): SedDelimitedPart {
  let value = "";
  for (let i = start; i < script.length; i++) {
    const ch = script[i];
    if (ch === "\\") {
      if (i + 1 >= script.length)
        return { value, end: script.length, ok: false };
      // Keep the escape for the nested shell walk.  An escaped newline is a
      // sed continuation rather than a command boundary.
      value += ch + script[i + 1];
      i++;
      continue;
    }
    if (ch === delimiter) return { value, end: i + 1, ok: true };
    if (ch === "\n" || ch === "\r") return { value, end: i, ok: false };
    value += ch;
  }
  return { value, end: script.length, ok: false };
}

function analyzeSedSubstitutions(
  script: string,
  result: SedScriptAnalysis,
): void {
  const startRe = new RegExp(SED_SUBSTITUTION_START_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = startRe.exec(script)) !== null) {
    const delimiter = match[3];
    if (!delimiter || /[\w\s;{}\\\r\n]/.test(delimiter)) {
      // A missing/unsupported delimiter cannot be interpreted safely.
      result.unsafe = true;
      result.uncertain = true;
      startRe.lastIndex = match.index + match[0].length;
      continue;
    }
    const pattern = readSedDelimitedPart(script, startRe.lastIndex, delimiter);
    if (!pattern.ok) {
      result.unsafe = true;
      result.uncertain = true;
      startRe.lastIndex = Math.max(startRe.lastIndex, pattern.end);
      continue;
    }
    const replacement = readSedDelimitedPart(script, pattern.end, delimiter);
    if (!replacement.ok) {
      result.unsafe = true;
      result.uncertain = true;
      startRe.lastIndex = Math.max(startRe.lastIndex, replacement.end);
      continue;
    }
    // Flags end at the next sed command boundary.  Keep the whole tail for
    // the e check: GNU accepts numeric flags and whitespace before e (for
    // example `2e` and ` e`), and a malformed tail must not hide an e flag.
    let flagsEnd = replacement.end;
    while (flagsEnd < script.length && !/[;\r\n{}]/.test(script[flagsEnd]))
      flagsEnd++;
    const flags = script.slice(replacement.end, flagsEnd);
    if (flags.includes("e")) {
      result.unsafe = true;
      if (replacement.value.trim() === "") {
        result.uncertain = true; // e executes the pattern space
      } else {
        result.execCommands.push(replacement.value);
        // Replacement metacharacters can change the shell program after sed
        // expands '&' and backslash escapes.  Keep those forms conservative.
        if (/[&\\]`|\$\(/.test(replacement.value)) result.uncertain = true;
      }
      // Whitespace followed by another flag/command is not a flags-only
      // tail.  It is ambiguous for the nested ln walk, even though the sed
      // command itself is already an execution bailout.
      if (!/^[ \t]*[A-Za-z0-9]+[ \t]*$/.test(flags)) result.uncertain = true;
    }
    startRe.lastIndex = Math.max(startRe.lastIndex, flagsEnd);
  }
}

function readSedParenthesizedCommand(
  script: string,
  start: number,
): { command: string; end: number; ok: boolean } {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = start; i < script.length; i++) {
    const ch = script[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch !== ")") continue;
    depth--;
    if (depth === 0)
      return { command: script.slice(start + 1, i), end: i + 1, ok: true };
    if (depth < 0) break;
  }
  return { command: "", end: script.length, ok: false };
}

function analyzeSedScript(script: string): SedScriptAnalysis {
  const result: SedScriptAnalysis = {
    unsafe: false,
    execCommands: [],
    uncertain: false,
  };
  analyzeSedSubstitutions(script, result);
  const commandRe = new RegExp(SED_COMMAND_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = commandRe.exec(script)) !== null) {
    result.unsafe = true;
    if (match[3] !== "e") continue;
    const bodyStart = match.index + match[0].length;
    let cursor = bodyStart;
    while (cursor < script.length && /[ \t]/.test(script[cursor])) cursor++;
    if (script[cursor] === "(") {
      const parsed = readSedParenthesizedCommand(script, cursor);
      if (!parsed.ok || parsed.command.trim() === "") {
        result.uncertain = true;
        continue;
      }
      result.execCommands.push(parsed.command);
      // Backticks can contain a literal ')' and command substitutions can
      // contain nested shell programs.  If the scanner cannot prove the
      // parenthesized body, keep the ln walk conservative.
      if (parsed.command.includes("`") || parsed.command.includes("$("))
        result.uncertain = true;
      const remainder = script.slice(parsed.end);
      if (remainder.length > 0 && !/^[ \t]*(?:[;\n\r}]|$)/.test(remainder))
        result.uncertain = true;
      // The parentheses contain a shell program, not additional sed commands.
      commandRe.lastIndex = parsed.end;
      continue;
    }
    const newline = script.slice(cursor).search(/[\r\n]/);
    const end = newline < 0 ? script.length : cursor + newline;
    const command = script.slice(cursor, end).trim();
    if (command === "")
      result.uncertain = true; // e with no command uses pattern space
    else result.execCommands.push(command);
    // Do not skip the remainder: a later sed command can be after ';' and
    // must still be inspected.  The shell walk also sees the complete e body.
  }
  return result;
}

function sedScriptUnsafe(script: string): string | null {
  return analyzeSedScript(script).unsafe ? SED_UNSAFE_REASON : null;
}

/** Resolve ONE argument token against the workspace boundary.
 *  Returns a human-readable bail note or null when the token is fine.
 *  role "read" also refuses guarded-secret paths; role "write" only
 *  refuses outside-workspace targets (in-workspace guarded writes are the
 *  security layer's H1 block, never a gate prompt — one-voice rule). */
function checkPathArg(
  token: string | ShellWord | undefined,
  cwd: string | undefined,
  role: "read" | "write",
  workspaceCwd: string | undefined = cwd,
  variables?: ShellVariables,
  dashStdin = false,
  context?: WorkspaceDecisionContext,
): string | null {
  if (!cwd) return null; // no anchor → path proof impossible (flags still checked)
  if (token === undefined) return null;
  const preexpanded = typeof token !== "string";
  // String callers retain the old flattened-scanner behavior. ShellWord
  // callers have already undergone quote removal and expansion, so their
  // whitespace and empty-word boundaries are still intact.
  const tok = preexpanded ? token.text : token.replace(/\\(.)/g, "$1");
  if (tok === "") {
    if (!preexpanded) return null;
    return "names an empty argument — pre-approval cannot prove its boundary";
  }
  // Bash performs pathname expansion after parameter expansion. An
  // unexpanded pattern is not a proof of the files Bash will actually read
  // or write; fail closed rather than checking only the pattern's spelling.
  // Words produced by a successful glob expansion are literal argv data and
  // are marked by path-expansion.ts, so their matched names can be checked.
  if (/[*?\[]/.test(tok) && (!preexpanded || !shellWordGlobsAreLiteral(token)))
    return "names a glob whose matches cannot be proven inside the workspace";
  if (tok === "-" && dashStdin) return null;
  const home = homedir();

  const checkResolved = (
    value: string,
    literalTilde = false,
  ): string | null => {
    // A quoted/escaped tilde, or a tilde produced by a variable, is a literal
    // path component. resolveWorkspacePath intentionally expands tildes for
    // ordinary string callers, so anchor this one literally instead.
    const resolved = resolveWorkspacePath(
      literalTilde && value.startsWith("~") ? `${cwd}${sep}${value}` : value,
      cwd,
      context,
    );
    if (
      isWithinDefaultAllowedTmp(resolved, context) ||
      isWithinUserSkillsRoot(resolved, context) ||
      isTrustedToolTempFilePath(resolved, context)
    )
      return null;
    if (!isWithinWorkspace(workspaceCwd ?? cwd, resolved, context))
      return `${role === "write" ? "writes" : "reads/writes"} a path outside the workspace: "${resolved}"`;
    if (role === "read" && isGuardedSecretPath(resolved))
      return `reads a write-guarded path: "${resolved}"`;
    return null;
  };

  if (preexpanded) {
    try {
      return checkResolved(
        tok,
        tok.startsWith("~") && token.tildeExpanded !== true,
      );
    } catch {
      return "names an unresolved or ambiguous expansion — pre-approval cannot prove its boundary";
    }
  }

  if (
    tok.startsWith("~") &&
    (hasLiteralParameterExpansion(variables) ||
      hasQuotedTildeExpansion(variables))
  )
    return `names an unresolved or ambiguous expansion ("${tok}") — pre-approval cannot prove its boundary`;
  let literal = tok;
  if (tok === "~") literal = home;
  else if (tok.startsWith("~/")) literal = `${home}${sep}${tok.slice(2)}`;

  let expanded: string;
  try {
    // Unlike cd, an ordinary path argument named '-' is a literal filename
    // unless the command explicitly gives it stdin semantics.
    expanded =
      tok === "-"
        ? "-"
        : expandCdPath(
            tok,
            cwd,
            process.env.OLDPWD ?? null,
            variables,
            false,
            false,
            false,
            context,
          );
  } catch {
    return `names an unresolved or ambiguous expansion ("${tok}") — pre-approval cannot prove its boundary`;
  }

  // The scanner removes quote delimiters. Check the literal spelling too:
  // a single-quoted '$VAR' is data, while an unquoted/double-quoted one is
  // expanded by bash. If the two interpretations disagree, prompt rather
  // than accidentally approving the wrong path.
  const literalNote = checkResolved(literal);
  if (literalNote) return literalNote;
  if (expanded !== literal) return checkResolved(expanded);
  return null;
}

type InspectWord = string | ShellWord;

function textOf(word: InspectWord | undefined): string {
  return typeof word === "string" ? (word ?? "") : (word?.text ?? "");
}

// Commands for which a bare '-' file operand (or a path-valued option such
// as grep -f -) denotes standard input. A first pattern/program operand is
// handled separately by inspectPrefixedArgs. cp/mv/touch and path-oriented
// tools do not belong here: their '-' is a literal filename.
const STDIN_DASH_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "ag",
  "sed",
  "awk",
  "sort",
  "uniq",
  "comm",
  "diff",
  "cut",
  "tr",
  "sha256sum",
  "md5sum",
  "file",
  "python",
  "python3",
  "node",
  "ruby",
  "perl",
]);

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
  words: InspectWord[],
  cwd?: string,
  depth = 0,
  workspaceCwd: string | undefined = cwd,
  variables?: ShellVariables,
  context?: WorkspaceDecisionContext,
): string | null {
  // Destructive verbs that act with NO inner command — they delete or write a
  // named report file regardless of anything else, so they always fail closed.
  const BAIL = new Set(["-delete", "-fprint", "-fprintf", "-fls"]);
  const PATH_VERBS = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);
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
    const t = textOf(words[i]);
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
        const inner: InspectWord[] = [];
        let j = i + 1;
        let previous: string | undefined;
        for (; j < words.length; j++) {
          const word = textOf(words[j]);
          if (isExecTerminator(word, previous)) break;
          inner.push(words[j]);
          previous = word;
        }
        const innerStr = inner.map(textOf).join(" ").trim();
        if (innerStr) {
          const innerNote = safePrefixBoundaryNote(
            innerStr,
            cwd,
            depth + 1,
            workspaceCwd,
            variables,
            inner,
            context,
          );
          if (innerNote)
            return `runs "${innerStr}" via ${t}, which ${innerNote}`;
        }
        i = j; // resume after the exec terminator (or at end of segment)
        continue;
      }
      if (BAIL.has(t)) return `carries the destructive find verb "${t}"`;
      if (PATH_VERBS.has(t)) {
        const note = checkPathArg(
          words[++i],
          cwd,
          "read",
          workspaceCwd,
          variables,
          false,
          context,
        );
        if (note) return note;
        continue;
      }
      if (FIND_VALUE_VERBS.has(t)) {
        i++;
        continue;
      }
      if (BOOLS.has(t)) continue;
      return `carries an unrecognized find verb "${t}" — pre-approval cannot prove what it does`;
    }
    const note = checkPathArg(
      words[i],
      cwd,
      "read",
      workspaceCwd,
      variables,
      false,
      context,
    );
    if (note) return note;
  }
  return null;
}

/** Flag/positional walk for one spec'd command (find handled elsewhere). */
function inspectPrefixedArgs(
  words: InspectWord[],
  spec: PrefixArgSpec,
  cwd: string | undefined,
  depth = 0,
  workspaceCwd: string | undefined = cwd,
  variables?: ShellVariables,
  context?: WorkspaceDecisionContext,
): string | null {
  const rawCmd = textOf(words[0]);
  const cmd = rawCmd.startsWith("/") ? commandBaseName(rawCmd) : rawCmd;
  if (cmd !== rawCmd && words.length > 0) {
    words = [...words];
    words[0] = cmd;
  }
  if (cmd === "find")
    return findSegmentNote(words, cwd, depth, workspaceCwd, variables, context);
  const positionals: InspectWord[] = [];
  let patternFlagSeen = false;
  let sawTargetDir = false;
  let interpreterOpaque = false;
  const stdinDash = STDIN_DASH_COMMANDS.has(cmd);
  for (let i = 1; i < words.length; i++) {
    // Once an interpreter code/module option is consumed, every remaining
    // word is an opaque script argument, not another interpreter option or
    // a script pathname.
    if (interpreterOpaque || (spec.scriptFirst && positionals.length > 0))
      break;
    const t = textOf(words[i]);
    if (t === "--") {
      for (i++; i < words.length; i++) positionals.push(words[i]);
      break;
    }
    // A bare dash is stdin only in a file-operand slot. In the first
    // pattern/program slot it is data (for example, `grep - /etc/passwd`
    // uses "-" as the pattern), and interpreters likewise use it as the
    // script-from-stdin marker rather than dropping the following argv.
    const dashStartsPatternOrScript =
      positionals.length === 0 &&
      ((spec.patternLeading && !patternFlagSeen) || spec.scriptFirst === true);
    if (t === "-" && stdinDash && !dashStartsPatternOrScript) continue;
    if (t.startsWith("--")) {
      const resolved = resolveLongOption(cmd, spec, t);
      if (resolved.status === "ambiguous")
        return `uses the ambiguous GNU long-option abbreviation "${resolved.name}"`;
      if (resolved.status === "unknown") {
        // Preserve the historical bare-unknown boolean behavior, but never
        // guess the meaning of an inline value: it may hide a new operand or
        // a destructive option introduced by a newer GNU version.
        if (resolved.hasEquals)
          return `uses the unknown GNU long option "${resolved.name}" with an inline value`;
        continue;
      }
      const option = resolved.option!;
      const name = option.name;
      if (option.behavior === "bail" || GLOBAL_BAIL_LONG.has(name))
        return `carries the write/exec/external-program flag "${name}"`;
      if (option.behavior === "boolean") {
        if (resolved.hasEquals)
          return `gives the boolean GNU long option "${name}" an inline value`;
        continue;
      }
      if (option.operand === "optional" && !resolved.hasEquals) continue;
      let value: InspectWord;
      if (resolved.inline !== null)
        value = { text: resolved.inline, quoted: false };
      else {
        value = words[++i];
        if (value === undefined)
          return `the GNU long option "${name}" is missing its required operand`;
      }
      if (
        option.behavior === "pattern" ||
        (option.behavior === "script" && spec.scriptCheck) ||
        name === spec.patternFlag
      )
        patternFlagSeen = true;
      if (
        spec.patternLeading &&
        name === "--file" &&
        option.behavior === "path"
      )
        patternFlagSeen = true;
      if (name === "--target-directory" && (cmd === "cp" || cmd === "mv"))
        sawTargetDir = true;
      if (spec.scriptFirst && name === "--eval") interpreterOpaque = true;
      if (option.behavior === "path") {
        const note = checkPathArg(
          value,
          cwd,
          (cmd === "cp" || cmd === "mv") && name === "--target-directory"
            ? "write"
            : "read",
          workspaceCwd,
          variables,
          stdinDash,
          context,
        );
        if (note) return note;
      } else if (option.behavior === "script") {
        const note = sedScriptUnsafe(textOf(value));
        if (note) return note;
      }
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
        if (
          spec.scriptFirst &&
          (spec.codeShort?.includes(ch) ||
            ((cmd === "python" || cmd === "python3") && ch === "m"))
        )
          interpreterOpaque = true;
        if (isPath && spec.patternLeading && ch === "f") patternFlagSeen = true;
        if (cmd === "cp" || cmd === "mv")
          sawTargetDir = sawTargetDir || ch === "t";
        const inlineValue = letters.slice(k + 1);
        let value: InspectWord;
        if (inlineValue) value = { text: inlineValue, quoted: false };
        else {
          const next = words[++i];
          if (next === undefined)
            return `the option "-${ch}" is missing its required operand`;
          value = next;
        }
        const val = textOf(value);
        if (isPath) {
          const note = checkPathArg(
            value,
            cwd,
            (cmd === "cp" || cmd === "mv") && ch === "t" ? "write" : "read",
            workspaceCwd,
            variables,
            stdinDash,
            context,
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
    positionals.push(words[i]);
  }
  if (interpreterOpaque || spec.skipPositional) return null;
  let start = 0;
  if (spec.patternLeading && !patternFlagSeen && positionals.length > 0) {
    if (spec.scriptCheck) {
      const note = sedScriptUnsafe(textOf(positionals[0]));
      if (note) return note;
    }
    start = 1;
  }
  if (spec.scriptFirst && positionals.length > 0) {
    // Interpreter: the script path is a read; the rest are opaque args.
    return checkPathArg(
      positionals[0],
      cwd,
      "read",
      workspaceCwd,
      variables,
      stdinDash,
      context,
    );
  }
  if (spec.cpMv) {
    const sources = sawTargetDir ? positionals : positionals.slice(0, -1);
    const dests = sawTargetDir ? [] : positionals.slice(-1);
    for (const p of sources) {
      const note = checkPathArg(
        p,
        cwd,
        "read",
        workspaceCwd,
        variables,
        false,
        context,
      );
      if (note) return note;
    }
    for (const p of dests) {
      const note = checkPathArg(
        p,
        cwd,
        "write",
        workspaceCwd,
        variables,
        false,
        context,
      );
      if (note) return note;
    }
    return null;
  }
  const role = spec.role ?? "read";
  for (const p of positionals.slice(start)) {
    const note = checkPathArg(
      p,
      cwd,
      role,
      workspaceCwd,
      variables,
      stdinDash,
      context,
    );
    if (note) return note;
  }
  return null;
}

/** Quote/escape-strip only the first shell word for prefix recognition. */
function inspectionCommandName(segment: string): string {
  const input = segment.trim();
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) break;
    out += ch;
  }
  return out;
}

/** Split one already-scanned segment into quote-stripped shell words. */
function splitInspectionWords(segment: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let started = false;
  let comment = false;
  const flush = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (comment) {
      if (ch === "\n") comment = false;
      continue;
    }
    if (escaped) {
      if (ch !== "\n") {
        word += ch;
        started = true;
      }
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else word += ch;
      started = true;
      continue;
    }
    // ANSI-C ($'...') and locale ($"...") quotes remove the dollar sign.
    if (ch === "$" && (segment[i + 1] === "'" || segment[i + 1] === '"')) {
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    // The native scanner has already removed comments from its flattened
    // view; do the same here so a commented `-exec ln` is not an execution.
    if (ch === "#" && !started) {
      comment = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    word += ch;
    started = true;
  }
  if (escaped) word += "\\";
  flush();
  return words;
}

function isLnCommand(
  word: string | undefined,
  allowWhitespace = false,
): boolean {
  if (!word) return false;
  // Raw evaluator command names may still carry shell quotes; expanded
  // ShellWords already have them removed.  Do not reinterpret a quoted
  // whole-command string containing whitespace as an executable named ln.
  const candidate =
    allowWhitespace && /\s/.test(word) ? word : inspectionCommandName(word);
  return commandBaseName(candidate, allowWhitespace) === "ln";
}

/** Return the command executed by a command/builtin wrapper, if any. */
function commandWrapperRemainder(
  words: readonly InspectWord[],
  wrapper: "command" | "builtin",
): InspectWord[] | null {
  const wordAt = (index: number) => textOf(words[index]);
  let i = 1;
  if (wrapper === "builtin") {
    if (wordAt(i) === "--") i++;
    else if (wordAt(i).startsWith("-")) return null;
    return i < words.length ? words.slice(i) : null;
  }
  while (i < words.length) {
    const option = wordAt(i);
    if (option === "--") {
      i++;
      break;
    }
    if (!option.startsWith("-") || option === "-") break;
    const flags = option.slice(1);
    // -v and -V only look up a command; they do not execute ln.
    if (flags.includes("v") || flags.includes("V")) return null;
    // command's execution option is -p. Unknown options cannot turn the
    // following word into an executed command.
    if (!/^p+$/.test(flags)) return null;
    i++;
  }
  return i < words.length ? words.slice(i) : null;
}

type EnvLongOptionSpec = {
  name: string;
  operand: "none" | "required" | "optional";
  split?: boolean;
  terminal?: boolean;
};

// Keep the GNU env long-option set recognized by this parser here, rather
// than only the options whose operands affect command discovery. Besides
// accepting valid env forms, this makes ambiguous abbreviations (for example
// --i between --ignore-environment and --ignore-signal) fail closed like
// getopt_long. Newer options not understood here remain fail-closed.
const ENV_LONG_OPTIONS: readonly EnvLongOptionSpec[] = [
  { name: "--argv0", operand: "required" },
  { name: "--chdir", operand: "required" },
  { name: "--debug", operand: "none" },
  { name: "--ignore-environment", operand: "none" },
  { name: "--null", operand: "none" },
  { name: "--split-string", operand: "required", split: true },
  { name: "--unset", operand: "required" },
  { name: "--block-signal", operand: "optional" },
  { name: "--default-signal", operand: "optional" },
  { name: "--ignore-signal", operand: "optional" },
  { name: "--list-signal-handling", operand: "none" },
  { name: "--help", operand: "none", terminal: true },
  { name: "--version", operand: "none", terminal: true },
];

function resolveEnvLongOption(name: string): EnvLongOptionSpec | null {
  const exact = ENV_LONG_OPTIONS.find((spec) => spec.name === name);
  if (exact) return exact;
  const matches = ENV_LONG_OPTIONS.filter((spec) => spec.name.startsWith(name));
  return matches.length === 1 ? matches[0] : null;
}

type EnvWrapperOptions = {
  cwd?: string;
  oldPwd?: string | null;
  variables?: ShellVariables;
  budget?: ShellExpansionBudget;
  env?: NodeJS.ProcessEnv;
  context?: WorkspaceDecisionContext;
};

type EnvWrapperState = {
  variables: ShellVariables;
  env: NodeJS.ProcessEnv;
  /** Directory used by the wrapped command, not by the parent shell. */
  cwd?: string;
};

const ENV_POSSIBLE_LN = Symbol("little-coder.envPossibleLn");
type EnvPossibleLnWord = ShellWord & { [ENV_POSSIBLE_LN]?: true };

function envPossibleLnWord(): InspectWord {
  return {
    text: "ln",
    quoted: false,
    [ENV_POSSIBLE_LN]: true,
  } as EnvPossibleLnWord;
}

function isEnvPossibleLnWord(word: InspectWord | undefined): boolean {
  return (
    typeof word !== "string" &&
    (word as EnvPossibleLnWord | undefined)?.[ENV_POSSIBLE_LN] === true
  );
}

function envAssignmentMayRunLn(assignment: string): boolean {
  return (
    assignment.includes("=") &&
    /\s/.test(assignment) &&
    /\bln\b/.test(assignment)
  );
}

function envAssignmentWord(value: string): EnvPossibleLnWord {
  const word = { text: value, quoted: true } as EnvPossibleLnWord;
  if (envAssignmentMayRunLn(value)) word[ENV_POSSIBLE_LN] = true;
  return word;
}

function createEnvWrapperState(options?: EnvWrapperOptions): EnvWrapperState {
  return {
    variables: cloneShellVariables(options?.variables),
    env: Object.assign(
      Object.create(null),
      options?.env ?? process.env,
    ) as NodeJS.ProcessEnv,
    cwd: options?.cwd,
  };
}

function envOptionsWithState(
  options: EnvWrapperOptions | undefined,
  state: EnvWrapperState,
): EnvWrapperOptions {
  return {
    ...options,
    cwd: state.cwd,
    variables: state.variables,
    env: state.env,
  };
}

/** Apply env's -C/--chdir operand to the wrapped command's directory.  The
 *  operand has already undergone shell expansion; in particular, '-' is a
 *  literal directory name for env, not cd's OLDPWD shorthand. */
function applyEnvWrapperChdir(
  operand: InspectWord,
  options: EnvWrapperOptions | undefined,
  state: EnvWrapperState,
): boolean {
  const value = textOf(operand);
  if (value.length === 0) return false;
  // All -C operands in one env invocation resolve from the directory in
  // which that env was invoked. In particular, options introduced by -S do
  // not compose with an earlier outer -C. A separately invoked nested env
  // receives the outer command's cwd as a fresh options.cwd instead.
  const cwd = options?.cwd ?? process.cwd();
  const literalTilde =
    value.startsWith("~") &&
    (typeof operand === "string" || operand.tildeExpanded !== true);
  try {
    const target = resolveWorkspacePath(
      literalTilde ? `${cwd}${sep}${value}` : value,
      cwd,
      options?.context,
    );
    try {
      if (!statSync(target).isDirectory()) return false;
    } catch (error) {
      // A missing directory makes env fail before executing the command.  It
      // is still useful to retain the resolved cwd for a conservative path
      // proof; other filesystem errors make the directory ambiguous.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    state.cwd = target;
    return true;
  } catch {
    return false;
  }
}

function clearEnvWrapperState(state: EnvWrapperState): void {
  const variables = cloneShellVariables();
  // Preserve quote metadata while removing all tracked values. The empty
  // environment must not fall back to process.env for nested env -S.
  for (const symbol of Object.getOwnPropertySymbols(state.variables))
    Reflect.set(variables, symbol, Reflect.get(state.variables, symbol));
  // These names have process/cwd fallbacks in the shell expander; an empty
  // env must explicitly shadow those fallbacks too.
  for (const name of ["HOME", "PWD", "OLDPWD"])
    setShellVariable(variables, name, undefined);
  state.variables = variables;
  state.env = Object.create(null) as NodeJS.ProcessEnv;
}

function unsetEnvWrapperVariable(state: EnvWrapperState, name: string): void {
  delete state.env[name];
  setShellVariable(state.variables, name, undefined);
}

function setEnvWrapperVariable(
  state: EnvWrapperState,
  assignment: string,
): void {
  const equal = assignment.indexOf("=");
  const name = assignment.slice(0, equal);
  const value = assignment.slice(equal + 1);
  state.env[name] = value;
  setShellVariable(state.variables, name, value);
}

/**
 * Translate the two env -S escapes that differ from Bash's word expander:
 * \_ is an argument separator outside double quotes (and a space inside
 * them), and \c terminates the split string. Keep the other escape forms for
 * the shell expander, which fails closed on forms it cannot bound.
 */
function normalizeEnvSplitString(text: string): string | null {
  let single = false;
  let double = false;
  let wordStart = true;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !double) {
      single = !single;
      out += ch;
      wordStart = false;
      continue;
    }
    if (ch === '"' && !single) {
      double = !double;
      out += ch;
      wordStart = false;
      continue;
    }
    if (!single && !double && /[ \t\n\v\f\r]/.test(ch)) {
      out += ch;
      wordStart = true;
      continue;
    }
    if (ch === "#" && !single && !double && wordStart) break;
    if (ch === "$" && !single) {
      let end = i + 2;
      if (
        text[i + 1] === "{" &&
        end < text.length &&
        /[A-Za-z_]/.test(text[end])
      ) {
        end++;
        while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
        if (text[end] === "}") {
          out += text.slice(i, end + 1);
          i = end;
          wordStart = false;
          continue;
        }
      }
      return null;
    }
    if (ch !== "\\") {
      out += ch;
      wordStart = false;
      continue;
    }
    const next = text[i + 1];
    if (single) {
      out += ch;
      wordStart = false;
      if (next === "\\" || next === "'") {
        out += next;
        i++;
      }
      continue;
    }
    if (next === undefined) return null;
    if (next === "_") {
      out += " ";
      wordStart = double ? false : true;
      i++;
      continue;
    }
    if (next === "c") {
      if (double) return null;
      break;
    }
    if (
      next === '"' ||
      next === "#" ||
      next === "$" ||
      next === "'" ||
      next === "\\" ||
      next === "f" ||
      next === "n" ||
      next === "r" ||
      next === "t" ||
      next === "v"
    ) {
      // Preserve valid escapes for the shell expander. In particular, an
      // escaped space is not env's \_ separator and is malformed here.
      out += ch + next;
      wordStart = false;
      i++;
      continue;
    }
    return null;
  }
  return single || double ? null : out;
}

function envOptionValueNeedsOpaqueHandling(value: string): boolean {
  return value.startsWith("-") && /[\s"'\\`$*?\[\]~#;!&|<>(){}]/.test(value);
}

/**
 * Return the command executed by env after its options/assignments.
 * An empty array is a valid invocation with no command; null is an unknown,
 * ambiguous, or malformed env option and must fail closed.
 */
function envWrapperRemainder(
  words: readonly InspectWord[],
  options?: EnvWrapperOptions,
  state: EnvWrapperState = createEnvWrapperState(options),
  lookupDepth = 0,
): InspectWord[] | null {
  const oldPwd =
    options?.oldPwd !== undefined
      ? options.oldPwd
      : (process.env.OLDPWD ?? null);
  let possibleLnAssignment = false;
  const applyAssignment = (word: InspectWord) => {
    setEnvWrapperVariable(state, textOf(word));
    if (isEnvPossibleLnWord(word)) possibleLnAssignment = true;
  };
  const splitWords = (text: string): InspectWord[] | null => {
    const normalized = normalizeEnvSplitString(text);
    if (normalized === null) return null;
    const expand = (value: string) =>
      expandShellSegment(value, {
        cwd: options?.cwd ?? process.cwd(),
        oldPwd,
        env: options?.env ?? process.env,
        variables: options?.variables,
        budget: options?.budget,
      });
    const expanded = expand(normalized);
    if (expanded) return expanded.words;
    // env -S performs its own word splitting. If the outer expander rejected
    // an unquoted multi-word variable, resolve a variable-only split string
    // directly rather than losing the command it names.
    const variableOnly = normalized
      .trim()
      .match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
    if (variableOnly) {
      const variable = getShellVariable(variableOnly[1], {
        cwd: options?.cwd ?? process.cwd(),
        oldPwd,
        env: options?.env ?? process.env,
        variables: options?.variables,
      });
      if (variable.set) {
        const value = variable.value;
        // env appends a variable value to the current argument; it does not
        // re-split that value. Keep assignments opaque so a value such as
        // "FOO=bar echo" cannot hide a command in the remaining argv.
        if (envOptionValueNeedsOpaqueHandling(value)) return null;
        if (value.includes("=")) return [envAssignmentWord(value)];
        return splitInspectionWords(value);
      }
    }
    // A split string can contain options around a variable whose value needs
    // env's own splitting (for example -i ${LN}). Substitute those references
    // and retry instead of leaving an opaque ${LN} word that hides ln.
    let substitutedVariable = false;
    let opaqueOption = false;
    const opaqueValues = new Map<string, string>();
    const reservedSubstitutionText = [
      normalized,
      options?.cwd ?? process.cwd(),
      oldPwd ?? "",
      ...Object.values(options?.env ?? process.env),
      ...Object.values(options?.variables ?? {}),
    ].join("\0");
    let opaqueCounter = 0;
    const simpleAssignment = /^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./=-]*$/;
    const substituted = normalized.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_match, name: string) => {
        substitutedVariable = true;
        const variable = getShellVariable(name, {
          cwd: options?.cwd ?? process.cwd(),
          oldPwd,
          env: options?.env ?? process.env,
          variables: options?.variables,
        });
        if (variable.set) {
          const value = variable.value;
          if (envOptionValueNeedsOpaqueHandling(value)) opaqueOption = true;
          const complexAssignment =
            !value.startsWith("-") &&
            value.includes("=") &&
            !simpleAssignment.test(value);
          if (complexAssignment) {
            let token: string;
            do {
              token = `__LC_ENV_OPAQUE_${opaqueCounter++}__`;
            } while (reservedSubstitutionText.includes(token));
            opaqueValues.set(token, value);
            return token;
          }
          return value;
        }
        return "";
      },
    );
    if (substitutedVariable) {
      if (opaqueOption) return null;
      const retry = expand(substituted);
      if (opaqueValues.size === 0) return retry?.words ?? null;
      // Placeholders keep complex assignments opaque while the surrounding
      // split string is processed. Restore the raw
      // values afterwards; env does not re-split or re-expand them.
      const words = retry?.words ?? splitInspectionWords(substituted);
      const tokens = [...opaqueValues.keys()].sort(
        (a, b) => b.length - a.length,
      );
      const pattern = new RegExp(tokens.join("|"), "g");
      return words.map((word) => {
        const text = typeof word === "string" ? word : word.text;
        let substitutedOpaqueValue = false;
        const restored = text.replace(pattern, (token) => {
          substitutedOpaqueValue = true;
          return opaqueValues.get(token) ?? token;
        });
        if (!substitutedOpaqueValue) return word;
        let restoredWord: EnvPossibleLnWord;
        if (typeof word === "string") {
          restoredWord = { text: restored, quoted: true };
        } else {
          word.text = restored;
          word.quoted = true;
          restoredWord = word;
        }
        if (envAssignmentMayRunLn(restored))
          restoredWord[ENV_POSSIBLE_LN] = true;
        return restoredWord;
      });
    }
    // An unresolved parameter form cannot prove which command env will run.
    if (normalized.includes("$")) return null;
    return splitInspectionWords(normalized);
  };

  const invalidOperand = (kind: "unset" | "chdir", value: string) =>
    (kind === "unset" && (value.length === 0 || value.includes("="))) ||
    (kind === "chdir" && value.length === 0);

  const isLookupOnly = (argv: readonly InspectWord[], depth = 0): boolean => {
    if (depth > 8 || argv.length === 0) return false;
    if (commandBaseName(textOf(argv[0])) === "env") {
      const nestedOptions = envOptionsWithState(options, state);
      const rest = envWrapperRemainder(
        argv,
        nestedOptions,
        createEnvWrapperState(nestedOptions),
        depth + 1,
      );
      return rest !== null && isLookupOnly(rest, depth + 1);
    }
    if (textOf(argv[0]) !== "command") return false;
    for (let i = 1; i < argv.length; i++) {
      const option = textOf(argv[i]);
      if (option === "--" || !option.startsWith("-") || option === "-")
        return isLookupOnly(
          argv.slice(i + (option === "--" ? 1 : 0)),
          depth + 1,
        );
      let lookup = false;
      for (const flag of option.slice(1)) {
        if (flag === "p") continue;
        if (flag === "v" || flag === "V") {
          lookup = true;
          continue;
        }
        return false;
      }
      if (lookup) return true;
    }
    return false;
  };

  const parse = (
    argv: readonly InspectWord[],
    start: number,
    depth: number,
  ): InspectWord[] | null => {
    // A split string can itself contain -S. Bound nesting so malformed or
    // adversarial input cannot recurse without limit.
    if (depth > 16) return null;
    let i = start;
    let optionsEnded = false;
    optionLoop: while (i < argv.length) {
      const option = textOf(argv[i]);
      if (optionsEnded) {
        // -- ends option parsing, not env's NAME=VALUE operand processing.
        if (option.includes("=")) {
          applyAssignment(argv[i]);
          i++;
          continue;
        }
        break;
      }
      if (option === "--") {
        optionsEnded = true;
        i++;
        continue;
      }
      // A lone dash is env's -i shorthand, not the command name.
      if (option === "-") {
        clearEnvWrapperState(state);
        i++;
        continue;
      }
      if (option.startsWith("--")) {
        const equal = option.indexOf("=");
        const longName = equal >= 0 ? option.slice(0, equal) : option;
        const spec = resolveEnvLongOption(longName);
        if (!spec || (spec.operand === "none" && equal >= 0)) return null;
        // --help/--version exit without executing a following command.
        if (spec.terminal) return [];
        // Optional signal arguments are accepted only with =VALUE; a
        // following word is the command, not the optional operand.
        if (spec.operand === "none" || spec.operand === "optional") {
          if (spec.name === "--ignore-environment") clearEnvWrapperState(state);
          i++;
          continue;
        }
        let operand: InspectWord;
        let next: number;
        if (equal >= 0) {
          operand = option.slice(equal + 1);
          next = i + 1;
        } else {
          if (i + 1 >= argv.length) return null;
          operand = argv[i + 1];
          next = i + 2;
        }
        if (
          (spec.name === "--unset" &&
            invalidOperand("unset", textOf(operand))) ||
          (spec.name === "--chdir" && invalidOperand("chdir", textOf(operand)))
        )
          return null;
        if (spec.name === "--unset")
          unsetEnvWrapperVariable(state, textOf(operand));
        if (
          spec.name === "--chdir" &&
          !applyEnvWrapperChdir(operand, options, state)
        )
          return null;
        if (spec.split) {
          // -S inserts its split words before the remaining argv. Those
          // words may contain more env options and NAME=VALUE assignments,
          // so parse the combined argv instead of treating the first split
          // word as an opaque command.
          const split = splitWords(textOf(operand));
          if (!split) return null;
          return parse([...split, ...argv.slice(next)], 0, depth + 1);
        }
        i = next;
        continue;
      }
      if (option.startsWith("-")) {
        const flags = option.slice(1);
        for (let k = 0; k < flags.length; k++) {
          const flag = flags[k];
          // These are the boolean short options. In particular, -v is
          // env's debug flag, not command's lookup-only -v.
          if (flag === "i") {
            clearEnvWrapperState(state);
            continue;
          }
          if (flag === "0" || flag === "v") continue;
          if (flag !== "u" && flag !== "C" && flag !== "a" && flag !== "S")
            return null;
          const attached = flags.slice(k + 1);
          const hasAttached = attached.length > 0;
          const operandIndex = hasAttached ? i : i + 1;
          if (!hasAttached && operandIndex >= argv.length) return null;
          const operandWord: InspectWord = hasAttached
            ? { text: attached, quoted: false }
            : argv[operandIndex];
          const operand = textOf(operandWord);
          const next = hasAttached ? i + 1 : i + 2;
          if (
            (flag === "u" && invalidOperand("unset", textOf(operand))) ||
            (flag === "C" && invalidOperand("chdir", textOf(operand)))
          )
            return null;
          if (flag === "u") unsetEnvWrapperVariable(state, textOf(operand));
          if (
            flag === "C" &&
            !applyEnvWrapperChdir(operandWord, options, state)
          )
            return null;
          if (flag === "S") {
            const split = splitWords(operand);
            if (!split) return null;
            return parse([...split, ...argv.slice(next)], 0, depth + 1);
          }
          // A required short operand consumes the rest of this cluster (or
          // the next argv word), so no later character is another flag.
          i = next;
          continue optionLoop;
        }
        i++;
        continue;
      }
      // Once the first NAME=VALUE operand is seen, options are over: a
      // later dash word is the command, not another env option. Keep
      // consuming assignments until the first non-assignment command word.
      if (option.includes("=")) {
        applyAssignment(argv[i]);
        optionsEnded = true;
        i++;
        continue;
      }
      break;
    }
    return argv.slice(i);
  };

  const rest = parse(words, 1, 0);
  if (rest && possibleLnAssignment && !isLookupOnly(rest, lookupDepth))
    return [envPossibleLnWord(), ...rest];
  return rest;
}

function commandBaseName(
  word: string | undefined,
  allowWhitespace = false,
): string {
  if (!word || (!allowWhitespace && /\s/.test(word))) return "";
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

interface SedWordsAnalysis {
  scripts: string[];
  uncertain: boolean;
}

/** Extract sed programs without losing the distinction between an option
 *  operand and a file operand.  Opaque -f/--file programs and malformed or
 *  unknown forms are uncertain, which is intentionally fail-closed for the
 *  nested ln walk. */
function analyzeSedWords(words: readonly InspectWord[]): SedWordsAnalysis {
  const result: SedWordsAnalysis = { scripts: [], uncertain: false };
  if (prefixSpecCommandName(textOf(words[0])) !== "sed")
    return { scripts: [], uncertain: true };
  const spec = PREFIX_ARG_SPECS.sed;
  let optionScript = false;
  let positionalScript = false;
  let options = true;
  for (let i = 1; i < words.length; i++) {
    const t = textOf(words[i]);
    if (options && t === "--") {
      options = false;
      continue;
    }
    if (options && t.startsWith("--")) {
      const resolved = resolveLongOption("sed", spec, t);
      if (resolved.status !== "known" || !resolved.option) {
        result.uncertain = true;
        continue;
      }
      const option = resolved.option;
      if (option.behavior === "boolean") {
        if (resolved.hasEquals) result.uncertain = true;
        continue;
      }
      if (option.operand === "none") {
        if (resolved.hasEquals) result.uncertain = true;
        continue;
      }
      if (option.name === "--file") {
        optionScript = true;
        result.uncertain = true; // the script file is opaque
      }
      if (option.behavior === "script") optionScript = true;
      if (option.operand === "optional" && !resolved.hasEquals) continue;
      let value: InspectWord | undefined;
      if (resolved.inline !== null)
        value = { text: resolved.inline, quoted: false };
      else value = words[++i];
      if (value === undefined) {
        result.uncertain = true;
        continue;
      }
      if (option.behavior === "script") result.scripts.push(textOf(value));
      continue;
    }
    if (options && t.startsWith("-") && t.length > 1) {
      const letters = t.slice(1);
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k];
        if (ch === "e") {
          optionScript = true;
          const attached = letters.slice(k + 1);
          const value = attached
            ? ({ text: attached, quoted: false } as InspectWord)
            : words[++i];
          if (value === undefined) result.uncertain = true;
          else result.scripts.push(textOf(value));
          break;
        }
        if (ch === "f") {
          optionScript = true;
          result.uncertain = true;
          if (!letters.slice(k + 1) && i + 1 < words.length) i++;
          break;
        }
        if (ch === "l") {
          // -l takes the rest of its cluster or the next argv word.
          if (!letters.slice(k + 1)) {
            if (i + 1 >= words.length) result.uncertain = true;
            else i++;
          }
          break;
        }
        if (ch === "i") {
          // -i's optional suffix is attached; it is not another option.
          if (letters.slice(k + 1)) break;
          continue;
        }
        if (!"nErsuz".includes(ch)) result.uncertain = true;
      }
      continue;
    }
    if (!optionScript && !positionalScript) {
      result.scripts.push(t);
      positionalScript = true;
    }
  }
  if (!optionScript && !positionalScript) result.uncertain = true;
  return result;
}

function shellProgramMayRunLn(
  program: string,
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  if (depth > FIND_EXEC_MAX_DEPTH) return true;
  if (program.trim() === "") return false;
  // A quoted/escaped find terminator is still a terminator to the nested
  // find parser.  Replacing it outside the outer shell scan lets the shared
  // scanner see the inner program as a normal compound command.
  const normalized = program.replaceAll("\\;", FIND_EXEC_SENTINEL);
  const scan = scanBashSegmentsDetailed(normalized, true);
  if (scan.kind !== "segments" || scan.segments.length === 0) return true;
  const rawSegments = scan.rawSegments ?? scan.segments;
  let innerVariables = cloneShellVariables(options?.variables);
  const budget = options?.budget ?? { steps: 0, output: 0, depth: 0 };
  for (let i = 0; i < scan.segments.length; i++) {
    const oldPwd =
      options?.oldPwd === null
        ? null
        : (options?.oldPwd ?? process.env.OLDPWD ?? null);
    const nestedOptions: EnvWrapperOptions = {
      ...options,
      cwd: options?.cwd ?? process.cwd(),
      oldPwd,
      env: options?.env ?? process.env,
      variables: innerVariables,
      budget,
    };
    const expanded = expandShellSegment(rawSegments[i] ?? scan.segments[i], {
      cwd: nestedOptions.cwd ?? process.cwd(),
      oldPwd,
      env: nestedOptions.env,
      variables: innerVariables,
      budget,
    });
    // An inner expansion or quote form we cannot bound is a potential
    // mutation scope, not evidence that ln is absent.
    if (!expanded) return true;
    if (!expanded.hasCommandWord && expanded.words.length > 0) {
      // Carry simple assignment/unset state through the inner command chain;
      // otherwise `$LN` after `LN=ln` could be mistaken for an unrelated
      // command and hide the mutation.
      const next = assignmentSegmentVariables(
        expanded.words,
        innerVariables,
        budget,
      );
      if (!next) return true;
      innerVariables = next;
      nestedOptions.variables = innerVariables;
    }
    if (expanded.hasCommandWord && isShellStateCandidate(expanded.words))
      return true;
    if (wordsMayRunLn(expanded.words, depth + 1, nestedOptions)) return true;
  }
  return false;
}

function shellWordsMayRunLn(
  words: readonly InspectWord[],
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  let program: InspectWord | undefined;
  let foundCommandOption = false;
  for (let i = 1; i < words.length; i++) {
    const option = textOf(words[i]);
    if (option === "--") return true; // -c after -- is a script pathname
    if (option.startsWith("--")) continue;
    if (option.startsWith("-") && option.length > 1) {
      const flags = option.slice(1);
      const c = flags.indexOf("c");
      if (c < 0) continue;
      foundCommandOption = true;
      const attached = flags.slice(c + 1);
      program = attached ? { text: attached, quoted: false } : words[i + 1];
      if (program === undefined) return true;
      break;
    }
    // Without -c, sh/bash execute an opaque script file (or another
    // unsupported form), whose contents cannot prove ln absent.
    return true;
  }
  if (!foundCommandOption || program === undefined) return true;
  return shellProgramMayRunLn(textOf(program), depth + 1, options);
}

function sedCommandMayRunLn(
  words: readonly InspectWord[],
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  const analysis = analyzeSedWords(words);
  if (analysis.uncertain || analysis.scripts.length === 0) return true;
  for (const script of analysis.scripts) {
    const sed = analyzeSedScript(script);
    if (sed.uncertain) return true;
    for (const command of sed.execCommands) {
      if (shellProgramMayRunLn(command, depth + 1, options)) return true;
    }
  }
  return false;
}

/** Inspect command forms whose argv contains another shell program.  Null
 *  means that this is not such a form and the caller should continue with
 *  find/wrapper analysis. */
function nestedCommandMayRunLn(
  words: readonly InspectWord[],
  depth: number,
  options?: EnvWrapperOptions,
): boolean | null {
  if (words.length === 0) return null;
  const command = textOf(words[0]);
  const quoted = typeof words[0] !== "string" && words[0].quoted === true;
  if (!quoted && /\s/.test(command)) return null;
  const base = commandBaseName(command);
  if (base === "sh" || base === "bash")
    return shellWordsMayRunLn(words, depth, options);
  if (prefixSpecCommandName(command) === "sed")
    return sedCommandMayRunLn(words, depth, options);
  if (prefixSpecCommandName(command) === "awk")
    return awkWordsMayRunLn(words, depth, options);
  return null;
}

function wordsMayRunLn(
  words: readonly InspectWord[],
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  if (words.length === 0) return false;
  if (depth > FIND_EXEC_MAX_DEPTH) return true; // fail closed on deep nesting
  if (isEnvPossibleLnWord(words[0])) return true;
  const command = textOf(words[0]);
  const quotedCommand =
    typeof words[0] !== "string" && words[0].quoted === true;
  if (!command) return false;
  // A comment can disappear after an empty variable expansion. If words
  // remain outside the split string, do not let that literal #command hide
  // a possible ln in the remaining argv.
  if (!quotedCommand && command.startsWith("#") && words.length > 1)
    return true;
  if (!quotedCommand && /\s/.test(command)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command) && !quotedCommand) {
    const rest = words.slice(1);
    if (rest.length === 0) return false;
    const state = createEnvWrapperState(options);
    setEnvWrapperVariable(state, command);
    return wordsMayRunLn(rest, depth + 1, envOptionsWithState(options, state));
  }
  if (isLnCommand(command, quotedCommand)) return true;
  if (command === "!") return wordsMayRunLn(words.slice(1), depth + 1, options);
  const commandWrapper = commandBaseName(command);
  if (commandWrapper === "command" || commandWrapper === "builtin") {
    const rest = commandWrapperRemainder(words, commandWrapper);
    return rest !== null && wordsMayRunLn(rest, depth + 1, options);
  }
  if (commandBaseName(command) === "env") {
    const state = createEnvWrapperState(options);
    const rest = envWrapperRemainder(words, options, state);
    // Unknown or malformed env options cannot prove that ln is absent.
    if (rest === null) return true;
    return (
      rest.length > 0 &&
      wordsMayRunLn(rest, depth + 1, envOptionsWithState(options, state))
    );
  }
  const nested = nestedCommandMayRunLn(words, depth, options);
  if (nested !== null) return nested;
  // Analyze the original token objects, not a whitespace-joined string:
  // quoted inner executables and glob-injected verbs must keep their argv
  // boundaries.  The shared walker also skips predicate values.
  const analysis = analyzeFindSegment(words.map(textOf).join(" "), words);
  if (!analysis.isFind) return false;
  return analysis.execs.some((exec) => {
    const inner = exec.innerWords ?? [];
    return inner.length > 0 && wordsMayRunLn(inner, depth + 1, options);
  });
}

/** Whether a multi-exec find can run ln in any of its clauses. */
function multiExecFindMayRunLn(
  words: readonly InspectWord[],
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  if (words.length === 0) return false;
  if (depth > FIND_EXEC_MAX_DEPTH) return true;
  if (isEnvPossibleLnWord(words[0])) return true;
  const command = textOf(words[0]);
  const quotedCommand =
    typeof words[0] !== "string" && words[0].quoted === true;
  if (!command) return false;
  if (!quotedCommand && command.startsWith("#") && words.length > 1)
    return true;
  if (!quotedCommand && /\s/.test(command)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command) && !quotedCommand) {
    const rest = words.slice(1);
    if (rest.length === 0) return false;
    const state = createEnvWrapperState(options);
    setEnvWrapperVariable(state, command);
    return multiExecFindMayRunLn(
      rest,
      depth + 1,
      envOptionsWithState(options, state),
    );
  }
  if (command === "!")
    return multiExecFindMayRunLn(words.slice(1), depth + 1, options);
  const commandWrapper = commandBaseName(command);
  if (commandWrapper === "command" || commandWrapper === "builtin") {
    const rest = commandWrapperRemainder(words, commandWrapper);
    return rest !== null && multiExecFindMayRunLn(rest, depth + 1, options);
  }
  if (commandBaseName(command) === "env") {
    const state = createEnvWrapperState(options);
    const rest = envWrapperRemainder(words, options, state);
    if (rest === null) return true;
    return (
      rest.length > 0 &&
      multiExecFindMayRunLn(
        rest,
        depth + 1,
        envOptionsWithState(options, state),
      )
    );
  }
  const nested = nestedCommandMayRunLn(words, depth, options);
  if (nested !== null) return nested;
  const analysis = analyzeFindSegment(words.map(textOf).join(" "), words);
  if (!analysis.isFind || analysis.execs.length === 0) return false;
  return analysis.execs.some((exec) => {
    const inner = exec.innerWords ?? [];
    return inner.length > 0 && wordsMayRunLn(inner, depth + 1, options);
  });
}

/** Whether this segment can execute ln, including through wrappers/find.
 *  Expanded words are supplied by the decision loop when available so glob
 *  and variable expansion happen before find's verbs are parsed. */
function segmentMultiExecFindMayRunLn(
  segment: string,
  cachedWords?: readonly InspectWord[],
  cwd?: string,
  oldPwd: string | null = process.env.OLDPWD ?? null,
  variables?: ShellVariables,
  budget?: ShellExpansionBudget,
  env?: NodeJS.ProcessEnv,
): boolean {
  let words = cachedWords;
  if (!words) {
    const expanded = expandShellSegment(segment, {
      cwd: cwd ?? process.cwd(),
      oldPwd,
      env: env ?? process.env,
      variables,
      budget,
    });
    if (!expanded) return segment.includes("-exec");
    words = expanded.words;
  }
  return multiExecFindMayRunLn(words, 0, {
    cwd: cwd ?? process.cwd(),
    oldPwd,
    variables,
    budget,
    env,
  });
}

function segmentMayRunLn(
  segment: string,
  cachedWords?: readonly InspectWord[],
  cwd?: string,
  oldPwd: string | null = process.env.OLDPWD ?? null,
  variables?: ShellVariables,
  budget?: ShellExpansionBudget,
  env?: NodeJS.ProcessEnv,
): boolean {
  let words = cachedWords;
  if (!words) {
    const expanded = expandShellSegment(segment, {
      cwd: cwd ?? process.cwd(),
      oldPwd,
      env: env ?? process.env,
      variables,
      budget,
    });
    // An unresolved expansion cannot prove that ln is absent. In particular,
    // a wrapper such as `env $LN` may execute ln after expansion.
    if (!expanded) return true;
    words = expanded.words;
  }
  return wordsMayRunLn(words, 0, {
    cwd: cwd ?? process.cwd(),
    oldPwd,
    variables,
    budget,
    env,
  });
}

/** Record an ln mutation which can invalidate proofs in this decision. */
function markLnMutationScope(
  context: WorkspaceDecisionContext | undefined,
  segment: string,
): void {
  if (!context) return;
  context.lnMutationScope ??= { segment };
}

const LN_MUTATION_REASON =
  "bash whitelist: ln can replace a symlink within this command scope; refusing to reuse cached path proofs";

function lnMutationScopeDecision(
  policies: SandboxPolicies,
  context: WorkspaceDecisionContext,
): BashGateDecision | null {
  const scope = context.lnMutationScope;
  if (!scope) return null;
  return shellStateFlowDecision(policies, scope.segment, LN_MUTATION_REASON, {
    preserveDangerousAllow: true,
  });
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
  variables?: ShellVariables,
  expandedWords?: InspectWord[],
  context?: WorkspaceDecisionContext,
): string | null {
  const decisionContext = context ?? createWorkspaceDecisionContext();
  try {
    const c = segment.trim().replace(/\s+/g, " ");
    if (c.length === 0 && !expandedWords?.length) return null;
    let words: InspectWord[] | undefined = expandedWords;
    const possibleCommandName = words?.length
      ? textOf(words[0])
      : inspectionCommandName(segment) || c.split(" ")[0] || "";
    const possibleSpec = prefixSpecCommandName(possibleCommandName);
    if (!possibleSpec) return null;
    const isAwk = possibleSpec === "awk";
    const expandAwkWords =
      isAwk && (/\$[A-Za-z_]/.test(segment) || /[*?\[]/.test(segment));
    if (
      !words &&
      ((!isAwk && (/[$'"\\~]/.test(segment) || /[*?\[]/.test(segment))) ||
        expandAwkWords)
    ) {
      const expanded = expandShellSegment(segment, {
        cwd: cwd ?? process.cwd(),
        oldPwd: process.env.OLDPWD ?? null,
        env: process.env,
        variables,
        budget: decisionContext.expansion,
      });
      if (!expanded) return "argument inspection failed (fail closed)";
      words = expanded.words;
    }
    if (isAwk && !words) {
      words = c.split(" ");
      words[0] = "awk";
    }
    words ??= c.split(" ");
    if (words.length === 0) return "argument inspection failed (fail closed)";
    const commandName = prefixSpecCommandName(textOf(words[0]));
    if (!commandName) return "argument inspection failed (fail closed)";
    if (textOf(words[0]) !== commandName) {
      words = [...words];
      words[0] = commandName;
    }
    const spec = PREFIX_ARG_SPECS[commandName];
    if (!spec) return "argument inspection failed (fail closed)";
    return inspectPrefixedArgs(
      words,
      spec,
      cwd,
      depth,
      workspaceCwd,
      variables,
      decisionContext,
    );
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
    if (ch === "$") {
      // A parameter expansion is part of the cd word, not a command
      // separator. Skip it here; resolveCdTarget remains authoritative and
      // rejects arithmetic, command substitution, and unknown forms.
      if (c[i + 1] === "(") return null;
      if (c[i + 1] === "{") {
        let depth = 1;
        let quote: "'" | '"' | null = null;
        let end = -1;
        for (let j = i + 2; j < c.length; j++) {
          const inner = c[j];
          if (quote !== null) {
            if (inner === "\\") j++;
            else if (inner === quote) quote = null;
            continue;
          }
          if (inner === "'" || inner === '"') {
            quote = inner;
            continue;
          }
          if (inner === "\\") {
            j++;
            continue;
          }
          if (inner === "{") depth++;
          else if (inner === "}") {
            depth--;
            if (depth === 0) {
              end = j;
              break;
            }
          } else if (inner === "`") return null;
        }
        if (end < 0) return null;
        i = end;
        continue;
      }
      if (/[A-Za-z0-9_]/.test(c[i + 1] ?? "")) {
        let j = i + 1;
        while (j < c.length && /[A-Za-z0-9_]/.test(c[j])) j++;
        i = j - 1;
      }
      continue;
    }
    if (ch === "|" || ch === "&" || ch === "(" || ch === "`") return null;
  }
  return quote !== null || escaped ? null : { text: "", separator: null };
}

export const DANGEROUS_PROMPT_TITLE = "Command not on the allowlist — run it?";

const ADVISORY_SUFFIX =
  "To have the user execute this command, call the tool 'dangerous_tool' " +
  "with the same command (and an optional timeout) — it prompts " +
  `'${DANGEROUS_PROMPT_TITLE}' and, if approved, executes the command and ` +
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
//   ask   — a 'Command not on the allowlist — run it?' prompt (bell, like ask_user);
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

/** Replace only an absolute command path with its basename.  Arguments and
 *  shell quoting after the first word are left untouched. */
function normalizeAbsoluteCommandSegment(segment: string): string {
  const leading = /^\s*/.exec(segment)?.[0] ?? "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let end = leading.length;
  for (; end < segment.length; end++) {
    const ch = segment[end];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) break;
  }
  if (end === leading.length) return segment;
  const first = inspectionCommandName(segment.slice(leading.length, end));
  if (!first.startsWith("/")) return segment;
  const base = commandBaseName(first);
  if (!base) return segment;
  return `${leading}${base}${segment.slice(end)}`;
}

/** Return the PREFIX_ARG_SPECS key for a bare or absolute command word. */
function prefixSpecCommandName(word: string | undefined): string | null {
  if (!word) return null;
  const unquoted = word.replace(/^["']|["']$/g, "").replace(/\\(.)/g, "$1");
  const name = unquoted.startsWith("/") ? commandBaseName(unquoted) : unquoted;
  return Object.prototype.hasOwnProperty.call(PREFIX_ARG_SPECS, name)
    ? name
    : null;
}

function matchesAnyPrefix(
  command: string,
  prefixes: readonly string[],
): boolean {
  const normalized = normalizeAbsoluteCommandSegment(command);
  return prefixes.some(
    (p) =>
      matchesSafePrefix(command, p) ||
      (normalized !== command && matchesSafePrefix(normalized, p)),
  );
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
    oldPwd?: string | null;
    workspaceCwd?: string;
    explicitAllow?: boolean;
    depth?: number;
    variables?: ShellVariables;
    env?: NodeJS.ProcessEnv;
    words?: InspectWord[];
    context?: WorkspaceDecisionContext;
  },
): SegmentClass {
  // Diagnostic and prefix matching retains the traditional whitespace
  // collapse. Keep a second, newline-preserving form for awk inspection:
  // awk comments end at a newline, and later lines may still be unsafe.
  // A leading negation changes only the exit status, not the command being
  // inspected. Strip it before both token and find analysis.
  while (/^!\s+/.test(segment.trim())) {
    segment = segment.trim().replace(/^!\s+/, "");
    if (overlay?.words?.length && textOf(overlay.words[0]) === "!")
      overlay.words = overlay.words.slice(1);
  }
  // Inspect the command behind command/builtin/env wrappers. This keeps
  // wrapper lookup-only forms inert while ensuring wrapped find execs and
  // wrapped python/typescript commands retain their policy scopes.
  const originalWords = overlay?.words ?? splitInspectionWords(segment);
  let wrapperState: EnvWrapperState | undefined;
  const pendingAssignments: string[] = [];
  const getWrapperState = (): EnvWrapperState => {
    if (!wrapperState) {
      wrapperState = createEnvWrapperState({
        cwd: overlay?.cwd,
        oldPwd: overlay?.oldPwd,
        variables: overlay?.variables,
        env: overlay?.env,
        context: overlay?.context,
      });
      for (const assignment of pendingAssignments)
        setEnvWrapperVariable(wrapperState, assignment);
      pendingAssignments.length = 0;
    }
    return wrapperState;
  };
  let unwrappedWords = originalWords;
  while (unwrappedWords.length > 0) {
    const word = unwrappedWords[0];
    if (isEnvPossibleLnWord(word)) return "dangerous";
    const command = textOf(word);
    const quoted = typeof word !== "string" && word.quoted === true;
    if (!quoted && command.startsWith("#") && unwrappedWords.length > 1)
      return "dangerous";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command) && !quoted) {
      if (wrapperState) setEnvWrapperVariable(wrapperState, command);
      else pendingAssignments.push(command);
      unwrappedWords = unwrappedWords.slice(1);
      continue;
    }
    const commandWrapper = commandBaseName(command);
    if (commandWrapper === "command" || commandWrapper === "builtin") {
      const rest = commandWrapperRemainder(unwrappedWords, commandWrapper);
      if (!rest) break;
      unwrappedWords = rest;
      continue;
    }
    if (commandBaseName(command) === "env") {
      const state = getWrapperState();
      const envOptions: EnvWrapperOptions = {
        cwd: state.cwd ?? overlay?.cwd,
        oldPwd: overlay?.oldPwd,
        variables: state.variables,
        env: state.env,
        budget: overlay?.context?.expansion,
        context: overlay?.context,
      };
      const envState = createEnvWrapperState(envOptions);
      const rest = envWrapperRemainder(unwrappedWords, envOptions, envState);
      wrapperState = envState;
      // Do not let an allowlisted env prefix hide a malformed wrapper.
      if (rest === null) return "dangerous";
      if (rest.length === 0) break;
      unwrappedWords = rest;
      continue;
    }
    if (command.includes("$")) {
      // If expansion failed, a literal find later in the wrapper argv is a
      // conservative fallback. If the command itself was variable-formed,
      // synthesize find from the exec-bearing tail so later inner policies
      // are still inspected rather than hidden by the unknown command.
      const commandIndex = unwrappedWords.findIndex((word, index) => {
        if (index === 0) return false;
        const candidate = textOf(word);
        return (
          isFindCommand(candidate) ||
          isLnCommand(candidate) ||
          matchesAnyPrefix(candidate, PYTHON_SAFE_PREFIXES) ||
          matchesAnyPrefix(candidate, TYPESCRIPT_SAFE_PREFIXES) ||
          matchesAllowList(candidate, prefixes)
        );
      });
      if (commandIndex > 0) {
        unwrappedWords = unwrappedWords.slice(commandIndex);
        continue;
      }
      if (
        unwrappedWords.some((word) =>
          ["-exec", "-execdir", "-ok", "-okdir"].includes(textOf(word)),
        )
      ) {
        unwrappedWords = ["find", ...unwrappedWords.slice(1)];
        continue;
      }
    }
    break;
  }
  if (unwrappedWords.length > 0 && unwrappedWords !== originalWords) {
    if (pendingAssignments.length > 0) getWrapperState();
    return classifySegment(
      unwrappedWords.map(textOf).join(" "),
      prefixes,
      policies,
      {
        ...overlay,
        cwd: wrapperState?.cwd ?? overlay?.cwd,
        words: unwrappedWords,
        variables: wrapperState?.variables ?? overlay?.variables,
        env: wrapperState?.env ?? overlay?.env,
        depth: (overlay?.depth ?? 0) + 1,
      },
    );
  }
  if (overlay && wrapperState) {
    overlay.variables = wrapperState.variables;
    overlay.env = wrapperState.env;
  }
  const expandedText = overlay?.words?.map(textOf).join(" ");
  const c = (expandedText ?? segment.trim().replace(/\s+/g, " ")).trim();
  const inspectionSegment = segment.trim().replace(/[^\S\r\n]+/g, " ");
  if (c.length === 0) return "dangerous";
  const inspect = overlay && !overlay.explicitAllow;
  if (overlay?.context) {
    // Do this before boundary inspection can return early. The wrapper-aware
    // walk also covers `env find` and `command find` multi-exec scopes.
    if (
      segmentMultiExecFindMayRunLn(
        segment,
        overlay.words,
        overlay.cwd,
        process.env.OLDPWD ?? null,
        overlay.variables,
        overlay.context.expansion,
        overlay.env,
      )
    )
      markLnMutationScope(overlay.context, segment);
  }
  // Recursion guard for find -exec scoping (`find … -exec find …`). At the
  // cap, still inspect the nested commands for denied python/typescript
  // scopes instead of letting an outer dangerous allowance hide them.
  if ((overlay?.depth ?? 0) >= FIND_EXEC_MAX_DEPTH) {
    const analysis = analyzeFindSegment(inspectionSegment, overlay?.words);
    if (!analysis.isFind)
      return classifySegment(segment, prefixes, policies, {
        ...overlay,
        depth: 0,
      });
    if (analysis.isFind) {
      let family: "python" | "typescript" | null = null;
      for (const exec of analysis.execs) {
        if (!exec.inner.trim()) continue;
        const inner = classifySegment(exec.inner, prefixes, policies, {
          ...overlay,
          depth: 0,
          words: exec.innerWords,
        });
        if (inner === "python" && policies.python !== "allow") {
          if (policies.python === "deny") return "python";
          family = "python";
        } else if (inner === "typescript" && policies.typescript !== "allow") {
          if (policies.typescript === "deny") return "typescript";
          family = "typescript";
        }
      }
      if (family && policies.dangerous !== "deny") return family;
    }
    return "dangerous";
  }
  if (isNonTsDiagnosticCommand(c)) return "safe";
  if (isTypescriptDiagnosticCommand(c))
    return policies.typescript === "allow" ? "safe" : "typescript";
  if (matchesAnyPrefix(c, PYTHON_SAFE_PREFIXES)) {
    if (policies.python !== "allow") return "python";
    // A family-wide "python may run" policy governs EXECUTION; the
    // external-file boundary still holds (`python ~/.hidden.py` prompts
    // even with python=allow).
    return inspect &&
      safePrefixBoundaryNote(
        c,
        overlay.cwd,
        0,
        overlay.workspaceCwd,
        overlay.variables,
        overlay.words,
        overlay.context,
      )
      ? "dangerous"
      : "safe";
  }
  if (matchesAnyPrefix(c, TYPESCRIPT_SAFE_PREFIXES))
    return policies.typescript === "allow" ? "safe" : "typescript";
  // awk is allowlisted for read-only text inspection, but its program is
  // code: a program that shells out (or is not inspectable) is caught all
  // the same as any other unlisted command. See awkProgramUnsafe.
  const awkWords = overlay?.words;
  if (
    isAwkCommand(inspectionSegment) ||
    (awkWords?.length && prefixSpecCommandName(textOf(awkWords[0])) === "awk")
  ) {
    if (awkProgramUnsafe(inspectionSegment, awkWords)) return "dangerous";
    // The program check covers the PROGRAM; file arguments are reads.
    return inspect &&
      safePrefixBoundaryNote(
        c,
        overlay.cwd,
        0,
        overlay.workspaceCwd,
        overlay.variables,
        overlay.words,
        overlay.context,
      )
      ? "dangerous"
      : "safe";
  }
  const allowlisted = matchesAllowList(c, prefixes);
  if (allowlisted || isFindCommand(c)) {
    const boundaryNote = inspect
      ? safePrefixBoundaryNote(
          c,
          overlay.cwd,
          0,
          overlay.workspaceCwd,
          overlay.variables,
          overlay.words,
          overlay.context,
        )
      : null;
    if (boundaryNote && !isFindCommand(c)) return "dangerous";
    // A find with -exec is only as safe as the command it runs: scope the
    // whole find segment by its INNER command (strictest wins), so a plain
    // search and `find … -exec grep …` stay safe while `find … -exec rm …` /
    // an unknown program fall under the (policy-governed) dangerous scope
    // instead of being silently auto-approved. The inner command's file
    // boundary was already checked by safePrefixBoundaryNote above.
    if (isFindCommand(c)) {
      // Use the expanded token objects when available.  Joining them for the
      // prefix match is only a compatibility view; recursive classification
      // below retains the original words and their internal newlines.
      const analysis = analyzeFindSegment(inspectionSegment, overlay?.words);
      if (analysis.execs.length > 0) {
        let dangerous = Boolean(boundaryNote) || !allowlisted;
        let family: "python" | "typescript" | null = null;
        for (const e of analysis.execs) {
          if (!e.inner.trim()) continue; // a bare exec verb runs nothing
          const inner = classifySegment(e.inner, prefixes, policies, {
            ...overlay,
            depth: (overlay?.depth ?? 0) + 1,
            // Without expanded tokens, leave words undefined so awk inspects
            // the newline-preserving reconstruction directly instead of
            // splitting its comments into unrelated shell words.
            words: e.innerWords,
          });
          // An explicit allow skips boundary inspection, not the inner
          // python/typescript policy walk. Keep scanning after dangerous
          // inner commands so a later denied family cannot be hidden.
          if (inner === "dangerous") {
            if (inspect) dangerous = true;
            continue;
          }
          if (inner === "python" && policies.python !== "allow") {
            if (policies.python === "deny") return "python";
            family = "python";
          } else if (
            inner === "typescript" &&
            policies.typescript !== "allow"
          ) {
            if (policies.typescript === "deny") return "typescript";
            family = "typescript";
          }
        }
        if (dangerous && policies.dangerous === "deny") return "dangerous";
        if (family) return family;
        return dangerous || !allowlisted ? "dangerous" : "safe";
      }
    }
    if (!allowlisted || boundaryNote) return "dangerous";
    return "safe";
  }
  return "dangerous";
}

/** True when the segment's command name is `find` (bare or a path form). */
function isFindCommand(segment: string): boolean {
  const first = inspectionCommandName(segment.trim());
  return commandBaseName(first) === "find";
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
  const first = inspectionCommandName(segment.trim());
  return (
    first === "awk" ||
    (first.startsWith("/") && commandBaseName(first) === "awk")
  );
}

/** True when the awk segment's program executes shell commands, writes
 *  files (print/printf redirection), or is not inspectable (see the
 *  section comment above). */
function awkProgramUnsafe(
  segment: string,
  expandedWords?: InspectWord[],
): boolean {
  // Keep newlines in the program text. A `#` comment ends at the newline;
  // collapsing it to a space would hide unsafe later lines. Expanded argv
  // words are already quote-stripped by the shell, so do not normalize their
  // internal whitespace a second time.
  const words: InspectWord[] =
    expandedWords ??
    segment
      .trim()
      .replace(/[^\S\r\n]+/g, " ")
      .split(/ +/);
  const wordText = (word: InspectWord | undefined) => textOf(word);
  let i = 1; // words[0] === "awk"
  while (i < words.length && wordText(words[i]).startsWith("-")) {
    const w = wordText(words[i]);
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
  return awkTextExecutesShell(
    words
      .slice(i)
      .map((word) => wordText(word))
      .join(" "),
  );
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

/** AWK/shell horizontal whitespace which may separate `system` from `(`.
 *  Newline is deliberately excluded: it terminates an awk statement (and an
 *  awk comment), rather than acting as horizontal spacing. */
function isAwkHorizontalWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\f" || ch === "\v" || ch === "\r";
}

/** Remove awk backslash continuations, including horizontal padding before
 *  LF/CRLF. The same normalized view is used by classification and the nested
 *  ln walk so neither can miss an operator split across a continued line. */
function normalizeAwkContinuations(text: string): string {
  return text.replace(/\\[ \t\f\v\r]*\n/g, "");
}

/** Scan awk program text (quotes already stripped by the bash scanner)
 *  for shell-execution constructs and file mutations. True on: a
 *  `system` call; a lone `|` (command pipe — `||` is logical OR and
 *  safe); `@` or `coproc` (gawk coprocess); `>` (or `>>`) inside a
 *  print/printf statement (file-write redirection — in awk a print
 *  statement's `>` is NEVER a comparison). String literals, comments,
 *  and regex literals are skipped. */
function awkTextExecutesShell(text: string): boolean {
  // awk removes backslash-newline pairs before lexing.  In particular, do
  // not let the newline terminate a statement between `system` and `(` or
  // between a print expression and its redirection.  Shell quote removal
  // does not perform this removal inside single-quoted awk programs.
  text = normalizeAwkContinuations(text);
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
    if (isAwkHorizontalWhitespace(ch)) continue;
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
        while (k < text.length && isAwkHorizontalWhitespace(text[k])) k += 1;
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

/** Extract the awk program for the nested ln walk.  Unknown options and
 *  opaque -f programs are uncertain, just as they are for classification. */
function awkWordsMayRunLn(
  words: readonly InspectWord[],
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  let i = 1;
  while (i < words.length && textOf(words[i]).startsWith("-")) {
    const word = textOf(words[i]);
    if (word === "--") {
      i++;
      break;
    }
    if (word === "-") break; // a bare dash is awk's program, not a flag
    if (word === "-v" || word === "-F") {
      i += 2;
      continue;
    }
    if (word.startsWith("-F")) {
      i++;
      continue;
    }
    return true;
  }
  if (i >= words.length) return true;
  const program = words.slice(i).map(textOf).join(" ");
  return awkTextMayRunLn(program, depth, options);
}

interface AwkCommandString {
  value: string;
  end: number;
  ok: boolean;
}

/** Read one awk quoted command and decode the escapes that can occur in a
 *  shell command.  Unknown escapes are retained conservatively. */
function readAwkCommandString(text: string, start: number): AwkCommandString {
  const quote = text[start];
  if (quote !== '"' && quote !== "'")
    return { value: "", end: start, ok: false };
  let value = "";
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === quote) return { value, end: i + 1, ok: true };
    if (ch !== "\\") {
      value += ch;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined) return { value, end: text.length, ok: false };
    if (next === "n") value += "\n";
    else if (next === "t") value += "\t";
    else if (next === "r") value += "\r";
    else if (next === "f") value += "\f";
    else if (next === "v") value += "\v";
    else value += next;
    i++;
  }
  return { value, end: text.length, ok: false };
}

function awkSingleCommandBody(body: string): string | null {
  let start = 0;
  while (start < body.length && /\s/.test(body[start])) start++;
  if (start >= body.length) return null;
  const parsed = readAwkCommandString(body, start);
  if (!parsed.ok || body.slice(parsed.end).trim() !== "") return null;
  return parsed.value;
}

/** Whether an awk program can execute ln through system(), a command pipe,
 *  or a coprocess.  Dynamic command expressions are uncertain and therefore
 *  fail closed; string data outside those forms is not a shell program. */
function awkTextMayRunLn(
  text: string,
  depth: number,
  options?: EnvWrapperOptions,
): boolean {
  text = normalizeAwkContinuations(text);
  let last = "";
  let lastQuoted: string | null = null;
  const runCommand = (command: string): boolean =>
    shellProgramMayRunLn(command, depth + 1, options);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (isAwkHorizontalWhitespace(ch)) continue;
    if (ch === '"' || ch === "'") {
      const parsed = readAwkCommandString(text, i);
      if (!parsed.ok) return true;
      lastQuoted = parsed.value;
      last = "value";
      i = parsed.end - 1;
      continue;
    }
    if (ch === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
      lastQuoted = null;
      last = ";";
      continue;
    }
    if (ch === "|") {
      if (text[i + 1] === "|") {
        i++;
        last = "op";
        lastQuoted = null;
        continue;
      }
      let commandIndex = i + 1;
      if (text[commandIndex] === "&") commandIndex++;
      while (commandIndex < text.length && /\s/.test(text[commandIndex]))
        commandIndex++;
      let nextCommand: string | null = null;
      let nextEnd = -1;
      if (text[commandIndex] === '"' || text[commandIndex] === "'") {
        const parsed = readAwkCommandString(text, commandIndex);
        if (!parsed.ok) return true;
        nextCommand = parsed.value;
        nextEnd = parsed.end;
        if (runCommand(nextCommand)) return true;
      }
      let afterPipe = commandIndex;
      while (afterPipe < text.length && /\s/.test(text[afterPipe])) afterPipe++;
      const inputForm = /^getline\b/.test(text.slice(afterPipe));
      if (inputForm && lastQuoted !== null && runCommand(lastQuoted))
        return true;
      if (nextCommand === null && !inputForm) return true;
      if (nextEnd >= 0) i = nextEnd - 1;
      last = "op";
      lastQuoted = null;
      continue;
    }
    if (ch === "@") {
      let commandIndex = i + 1;
      while (commandIndex < text.length && /\s/.test(text[commandIndex]))
        commandIndex++;
      if (text[commandIndex] !== '"' && text[commandIndex] !== "'") return true;
      const parsed = readAwkCommandString(text, commandIndex);
      if (!parsed.ok || runCommand(parsed.value)) return true;
      i = parsed.end - 1;
      last = "value";
      lastQuoted = null;
      continue;
    }
    if (ch === "/") {
      if (AWK_REGEX_CONTEXT.has(last)) {
        const end = skipAwkQuoted(text, i, "/");
        if (end < 0) return true;
        i = end - 1;
        last = "value";
      } else last = "op";
      lastQuoted = null;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      const word = text.slice(i, j);
      if (word === "system") {
        let k = j;
        while (k < text.length && isAwkHorizontalWhitespace(text[k])) k++;
        if (text[k] === "(") {
          const parsed = readSedParenthesizedCommand(text, k);
          if (!parsed.ok) return true;
          const command = awkSingleCommandBody(parsed.command);
          if (command === null || runCommand(command)) return true;
          i = parsed.end - 1;
          last = "value";
          lastQuoted = null;
          continue;
        }
      }
      if (word === "coproc") {
        let k = j;
        while (k < text.length && /\s/.test(text[k])) k++;
        if (text[k] !== '"' && text[k] !== "'") return true;
        const parsed = readAwkCommandString(text, k);
        if (!parsed.ok || runCommand(parsed.value)) return true;
        i = parsed.end - 1;
        last = "value";
        lastQuoted = null;
        continue;
      }
      last = AWK_KEYWORDS.has(word) ? word : "ident";
      lastQuoted = null;
      i = j - 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      i = j - 1;
      last = "num";
      lastQuoted = null;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "$") last = "value";
    else if (ch === "(") last = "(";
    else if (
      ch === "{" ||
      ch === "}" ||
      ch === ";" ||
      ch === "\n" ||
      ch === "\r"
    ) {
      last = ch;
      lastQuoted = null;
    } else last = "op";
    if (ch !== ")" && ch !== "]" && ch !== "$") lastQuoted = null;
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
  expandedWords?: InspectWord[],
): string {
  if (boundaryNote)
    return `bash whitelist: pre-approved command "${segment}" ${boundaryNote} — pre-approval covers in-workspace use only (approve once, /allow the exact prefix, or keep it inside the workspace)`;
  switch (scope) {
    case "python":
      return `python sandbox policy: segment "${segment}" would run python code, which is not pre-approved by policy`;
    case "typescript":
      return `typescript sandbox policy: segment "${segment}" would run the TS toolchain, which is not pre-approved by policy`;
    default:
      if (
        segment &&
        isAwkCommand(segment) &&
        awkProgramUnsafe(segment, expandedWords)
      )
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
 *  invisible sentinel — but ONLY for well-formed `find` segments whose
 *  shell metacharacters are those exec terminators. The shared
 *  bash scanner deliberately forbids an escaped `;` for EVERY command (an
 *  anti-separator-smuggling guard), so the gate can't otherwise see
 *  `find … -exec … \;` at all. After swapping outside-quote `\;` → sentinel
 *  we REQUIRE every sentinel-bearing segment to scan as a `find` command;
 *  other chain segments stay intact. Anything else (a structural failure,
 *  a non-find exec segment, an escaped `\&` the scanner still forbids,
 *  `$(…`…) falls back to the ORIGINAL string, so the scanner's guard keeps
 *  applying unchanged. The sentinel is undone
 *  (desentinel) before anything reaches the user. */
function isFindCommandWithWrappers(segment: string): boolean {
  let words: InspectWord[] = splitInspectionWords(
    segment.trim().replace(/^(?:!\s+)+/, ""),
  );
  while (words.length > 0) {
    const command = textOf(words[0]);
    const quoted = typeof words[0] !== "string" && words[0].quoted === true;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command) && !quoted) {
      words = words.slice(1);
      continue;
    }
    if (command === "command" || command === "builtin") {
      const rest = commandWrapperRemainder(words, command);
      if (!rest) return false;
      words = rest;
      continue;
    }
    if (commandBaseName(command) === "env") {
      const rest = envWrapperRemainder(words);
      if (rest === null || rest.length === 0) return false;
      words = rest;
      continue;
    }
    if (commandBaseName(command, true) === "find") return true;
    // A variable-formed find cannot be proven from its raw head, but an
    // exec-bearing tail is enough to normalize its escaped terminators; the
    // ordinary evaluator will still inspect the expanded command.
    return command.includes("$") && segment.includes("-exec");
  }
  return false;
}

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
  // Every sentinel-bearing segment must be a find command. Other segments
  // in a chain remain intact so a later shell command (including denied
  // python/typescript) is still inspected instead of being hidden by the
  // scanner's escaped-semicolon guard.
  const scan = scanBashSegmentsDetailed(out);
  if (scan.kind !== "segments" || scan.segments.length === 0)
    return { command, used: false };
  const execSegments = scan.segments.filter((segment) =>
    segment.includes(FIND_EXEC_SENTINEL),
  );
  if (
    execSegments.length === 0 ||
    execSegments.some((segment) => !isFindCommandWithWrappers(segment.trim()))
  )
    return { command, used: false };
  // Preserve the historical structural ask for an arbitrary find chain. A
  // chain is carved out only when it contains an ln mutation scope or a
  // command whose family policy must still be inspected (including a
  // variable-formed command that may need expansion).
  const inspectChain =
    scan.segments.length === 1 ||
    scan.segments.some((segment) => {
      if (segmentMayRunLn(segment)) return true;
      if (segment.includes("$")) return true;
      const cls = classifySegment(
        segment,
        getSafePrefixes(),
        DEFAULT_SANDBOX_POLICIES,
        { cwd: process.cwd() },
      );
      return cls === "python" || cls === "typescript";
    });
  if (!inspectChain) return { command, used: false };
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
  // Exact approval cannot carry the ordinary evaluator's assignment map.
  // If an approved chain uses both assignments and expansions, let the raw
  // evaluator resolve them instead of guessing at this scan's state.
  if (
    scan.segments.some((segment) =>
      /(?:^|\s)[A-Za-z_][A-Za-z0-9_]*=/.test(segment),
    ) &&
    command.includes("$")
  )
    return null;
  let dangerousAutoAllow = false;
  const decisionContext = createWorkspaceDecisionContext();
  for (const segment of scan.segments) {
    // Exact approval must not hide a later reader or a denied inner command.
    // Analyze the same decision-local ln scopes as the ordinary evaluator.
    if (
      scan.segments.length > 1 &&
      segmentMayRunLn(
        segment,
        undefined,
        cwd,
        process.env.OLDPWD ?? null,
        undefined,
        decisionContext.expansion,
      )
    )
      markLnMutationScope(decisionContext, segment);
    const pp = prefixPolicy?.(segment) ?? null;
    // Keep the existing strictest-policy behavior for other segments. A
    // full-command approval must not silently erase a deny or an ask
    // attached to one of the chain's individual commands.
    if (pp?.policy === "deny" || pp?.policy === "ask") return null;
    const expanded = expandShellSegment(segment, {
      cwd: cwd ?? process.cwd(),
      oldPwd: process.env.OLDPWD ?? null,
      env: process.env,
      budget: decisionContext.expansion,
    });
    if (!expanded && segment.includes("$")) return null;
    // As in the per-segment path, an exact dangerous-tool approval does
    // not turn a python/typescript ask or deny into an allow. Fall through
    // to the ordinary evaluator in that case; dangerous-scope approvals
    // continue below and become an auto-allow.
    const cls = classifySegment(segment, prefixes, policies, {
      cwd,
      context: decisionContext,
      words: expanded?.words,
    });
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
  if (decisionContext.lnMutationScope) return null;
  return {
    kind: "allow",
    reason: "",
    ...(dangerousAutoAllow ? { dangerousAutoAllow: true } : {}),
  };
}

/** Normalize a saved allow prefix with the same rules as /allow and the
 *  permanent-approval modal. The trailing word-boundary space is not part of
 *  the command identity used for whole-command matching. */
function normalizeCompoundApproval(command: string): string {
  return normalizeAllowPrefix(command).trim();
}

/** A compound approval is usable only when the shared scanner proves that it
 *  is a clean chain. Forbidden operators and malformed/empty segments keep
 *  falling through to the ordinary structural gate. */
function isCleanCompoundApproval(command: string): boolean {
  const scan = scanExactApprovalCommand(command);
  return scan.kind === "segments" && scan.segments.length > 1;
}

/**
 * Permanent approvals save the complete command as one normalized settings
 * prefix. Ordinary prefix matching is segment-based, so such a prefix never
 * covers its own chain. Recognize that saved form as an exact whole-command
 * approval, reusing the exact-session scan and policy checks. Equality is
 * deliberate: a longer chain (or extra argument) must not inherit approval.
 */
function exactCompoundSettingsApprovalDecision(
  command: string,
  prefixes: readonly string[],
  policies: SandboxPolicies,
  cwd: string | undefined,
  prefixPolicy?: (segment: string) => PrefixPolicyResult | null,
): BashGateDecision | null {
  const c = command.trim();
  const wholePolicy = prefixPolicy?.(c) ?? null;
  const normalizedCommand = normalizeCompoundApproval(c);
  const policyPrefix =
    wholePolicy?.policy === "allow" &&
    wholePolicy.prefix &&
    normalizeCompoundApproval(wholePolicy.prefix) === normalizedCommand
      ? wholePolicy.prefix
      : null;
  const prefix =
    prefixes.find(
      (candidate) => normalizeCompoundApproval(candidate) === normalizedCommand,
    ) ?? policyPrefix;
  if (!prefix || !isCleanCompoundApproval(c)) return null;
  if (!isCleanCompoundApproval(normalizeCompoundApproval(prefix))) return null;

  const compoundPolicy = (segment: string): PrefixPolicyResult | null => {
    if (segment === c)
      return {
        policy: "allow",
        prefix,
        source: "session",
        exact: true,
      };
    return prefixPolicy?.(segment) ?? null;
  };
  const approval = exactSessionApprovalDecision(
    c,
    prefixes,
    policies,
    cwd,
    compoundPolicy,
  );
  // If any segment has a stricter policy (or a python/typescript restriction
  // fails), the ordinary evaluator remains authoritative. In particular, do
  // not let the synthetic whole-command allow erase those decisions.
  if (!approval) return null;
  if (wholePolicy?.policy === "deny") {
    return {
      kind: "block",
      scope: "dangerous",
      segment: c,
      reason:
        `security prefix policy: segment "${c}" matches prefix "${wholePolicy.prefix ?? ""}" with policy "deny". ` +
        ADVISORY_SUFFIX,
    };
  }
  if (wholePolicy?.policy === "ask") return prefixAskDecision(c, wholePolicy);
  return approval;
}

function isDirectory(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false;
    // A directory can exist but not be searchable; cd would fail and must
    // not advance PWD/OLDPWD in the modeled shell state.
    accessSync(path, constants.X_OK);
    return true;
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
  // Shell assignments collected from earlier segments in this invocation.
  variables?: ShellVariables,
  // Internal bound for recursively peeled leading cd chains.
  cdDepth = 0,
  // Internal: expansion budget and canonicalization cache for this decision.
  context?: WorkspaceDecisionContext,
): BashGateDecision {
  const decisionContext = context ?? createWorkspaceDecisionContext();
  const c = (command ?? "").trim();
  if (cdDepth > 32)
    return shellStateFlowDecision(
      policies,
      c,
      "bash whitelist: cd chain exceeds the bounded recursion depth",
    );
  try {
    const exactApproval = exactSessionApprovalDecision(
      c,
      prefixes,
      policies,
      cwd,
      prefixPolicy,
    );
    if (exactApproval) return exactApproval;
    const compoundApproval = exactCompoundSettingsApprovalDecision(
      c,
      prefixes,
      policies,
      cwd,
      prefixPolicy,
    );
    if (compoundApproval) return compoundApproval;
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
            variables,
            cdDepth,
            decisionContext,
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
      variables,
      cdDepth,
      decisionContext,
    );
  } catch {
    return shellStateFlowDecision(
      policies,
      c,
      "bash whitelist: shell scanning or expansion failed closed",
    );
  }
}

/**
 * Parse a standalone assignment-only segment. Only simple, whitespace-free
 * values are accepted; anything with shell structure remains fail-closed.
 * The returned map includes earlier assignments so later path words can be
 * dereferenced without executing the shell.
 */
function assignmentSegmentVariables(
  inputWords: InspectWord[],
  variables: ShellVariables | undefined,
  budget: ShellExpansionBudget,
): ShellVariables | null {
  const words = [...inputWords];
  if (textOf(words[0]) === "export") words.shift();
  if (textOf(words[0]) === "unset") {
    if (words.length < 2) return null;
    // Validate the whole segment before mutating the owned sequential map.
    // A malformed later word must not leave earlier unsets committed.
    for (const word of words.slice(1)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(textOf(word))) return null;
    }
    const next = variables ?? cloneShellVariables(variables);
    for (const word of words.slice(1)) {
      setShellVariable(next, textOf(word), undefined);
    }
    return next;
  }
  if (words.length === 0) return null;
  const next = variables ?? cloneShellVariables(variables);
  // Keep the state map bounded as well as the expanded words/output.
  if (Object.keys(next).length > 512) return null;
  // Stage updates so a malformed word or unsupported append assignment has
  // the same all-or-nothing behavior as the former clone-and-return API.
  const pending = new Map<string, string | undefined>();
  for (const word of words) {
    const text = textOf(word);
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/.exec(text);
    if (!match) return null;
    // expandShellSegment has already performed quote removal, parameter
    // expansion, and assignment-RHS tilde expansion. Whitespace is legal in
    // an assignment value; a later unquoted use will fail closed if it would
    // split into multiple arguments.
    const name = match[1];
    if (match[2] === "+") {
      // Append assignment is persistent shell state too. Special directory
      // variables need their cwd/oldPwd context, so leave those fail-closed.
      if (["HOME", "PWD", "OLDPWD", "IFS", "CDPATH"].includes(name))
        return null;
      const previous = pending.has(name)
        ? pending.get(name)
        : Object.prototype.hasOwnProperty.call(next, name)
          ? next[name]
          : Object.prototype.hasOwnProperty.call(process.env, name)
            ? process.env[name]
            : undefined;
      const value = appendShellStateValue(budget, previous ?? "", match[3]);
      if (value === null) return null;
      pending.set(name, value);
    } else {
      pending.set(name, match[3]);
    }
  }
  // The caller supplies its mutable invocation-local map. Copying happens
  // only when a recursive/conditional boundary needs an independent map.
  for (const [name, value] of pending) setShellVariable(next, name, value);
  return next;
}

/** Syntactic candidate for a shell-state segment, including unsupported values. */
function isShellStateCandidate(segment: string | InspectWord[]): boolean {
  const normalized = Array.isArray(segment)
    ? segment
    : segment.trim().replace(/^(?:!\s+)+/, "");
  const first = Array.isArray(normalized)
    ? textOf(normalized[0])
    : (normalized.trim().split(/\s+/)[0] ?? "");
  if (first === "printf") {
    const words = Array.isArray(normalized)
      ? normalized
      : normalized.trim().split(/\s+/);
    if (
      words.some(
        (word) => textOf(word) === "-v" || textOf(word).startsWith("--assign"),
      )
    )
      return true;
  }
  if (
    [
      "export",
      "unset",
      "declare",
      "typeset",
      "readonly",
      "local",
      "set",
      "shopt",
      "alias",
      "unalias",
      "let",
      "read",
      "readarray",
      "mapfile",
      "source",
      ".",
      "eval",
      "time",
    ].includes(first)
  )
    return true;
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(first);
}

function shellRedirectsAllowState(
  redirects: readonly ShellRedirect[],
): boolean {
  return redirects.every(
    (redirect) =>
      (redirect.fdDup &&
        (redirect.fd === undefined || /^[0-2]$/.test(redirect.fd)) &&
        /^(?:0|1|2|-)$/.test(redirect.target?.text ?? "")) ||
      redirect.hereString ||
      redirect.hereDoc,
  );
}

function maskShellLiteralSpans(raw: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let ansiC = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      out += " ";
      if (ansiC && ch === "\\") {
        out += " ";
        i++;
        continue;
      }
      if (ch === "'") {
        quote = null;
        ansiC = false;
      }
      continue;
    }
    if (ch === "\\") {
      out += " ";
      if (i + 1 < raw.length) out += " ";
      i++;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      quote = "'";
      ansiC = true;
      out += "  ";
      i++;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      ansiC = false;
      out += " ";
      continue;
    }
    if (ch === '"') {
      quote = '"';
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function shellMutationAffectsLater(
  segments: readonly string[],
  index: number,
): boolean {
  const raw = maskShellLiteralSpans(segments[index] ?? "");
  const names = new Set<string>();
  let complexMutation = false;
  for (const match of raw.matchAll(/\$\{([^}]*)\}/g)) {
    const inner = match[1];
    const assignment =
      /^[!#@*]?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(?::=|\+?=)/.exec(inner);
    const nestedMutation =
      /\$\{[!#@*]?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?::=|\+?=)/.test(inner);
    if (/\[[^\]]*(?:=|\+\+|--)[^\]]*\]/.test(inner)) {
      complexMutation = true;
    } else if (
      assignment &&
      !nestedMutation &&
      !/^[!#@*]/.test(inner) &&
      !inner.includes("[")
    ) {
      names.add(assignment[1]);
    } else if (assignment || nestedMutation) {
      complexMutation = true;
    }
    if (names.size > 512) {
      complexMutation = true;
      names.clear();
    }
  }
  if (bashArithmeticMayMutate(raw)) complexMutation = true;
  if (names.size === 0 && !complexMutation) return false;
  for (let laterIndex = index + 1; laterIndex < segments.length; laterIndex++) {
    const later = maskShellLiteralSpans(segments[laterIndex] ?? "");
    if (complexMutation && (later.includes("$") || later.includes("~")))
      return true;
    for (const name of names) {
      const reference = new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`);
      if (reference.test(later)) return true;
      if (name === "HOME" && later.includes("~")) return true;
      if (name === "PWD" && later.includes("~+")) return true;
      if (name === "OLDPWD" && later.includes("~-")) return true;
      if (name === "IFS" && later.includes("$")) return true;
      if (name === "CDPATH" && /(?:^|[;\n])\s*cd\b/.test(later)) return true;
    }
  }
  return false;
}

function shellAndPredecessorNeedsVariables(
  raw: string,
  flattened: string,
): boolean {
  const command = flattened.trim().split(/\s+/)[0] ?? "";
  // These commands return before looking at redirection expansion or the
  // variable map. Every other redirect/cd predecessor needs its pre-state.
  if (command === "false" || command === "!" || command === "time")
    return false;
  return command === "cd" || /[<>]/.test(raw);
}

function shellAndPredecessorMayFail(
  raw: string,
  flattened: string,
  cwd: string | undefined,
  oldPwd: string | null,
  variables: ShellVariables,
  context?: WorkspaceDecisionContext,
): boolean {
  const command = flattened.trim().split(/\s+/)[0] ?? "";
  if (command === "false" || command === "!" || command === "time") return true;
  if (command === "cd") {
    const target = resolveCdTarget(
      raw,
      cwd ?? process.cwd(),
      oldPwd,
      variables,
      context,
    );
    if (target === null || !isDirectory(target)) return true;
  }
  if (!/[<>]/.test(raw)) return false;
  const expanded = expandShellSegment(raw, {
    cwd: cwd ?? process.cwd(),
    oldPwd,
    env: process.env,
    variables,
    budget: context?.expansion,
  });
  return expanded === null || !shellRedirectsAllowState(expanded.redirects);
}

function shellConditionalPrefixHasState(remainder: string): boolean {
  const scan = scanBashSegmentsDetailed(remainder, true);
  if (scan.kind !== "segments") return false;
  const rawSegments = scan.rawSegments ?? scan.segments;
  const separators = scan.separators ?? scan.segments.map(() => null);
  for (let i = 0; i < scan.segments.length; i++) {
    const raw = rawSegments[i] ?? scan.segments[i] ?? "";
    const flat = scan.segments[i] ?? "";
    if (
      isShellStateCandidate(raw) ||
      isShellStateCandidate(flat) ||
      (flat.trim().split(/\s+/)[0] ?? "") === "cd"
    )
      return true;
    if (separators[i] === ";" || separators[i] === "\n") break;
  }
  return false;
}

function shellStateFlowDecision(
  policies: SandboxPolicies,
  segment: string,
  reason = "bash whitelist: shell state changes in a conditional chain need approval so variable paths are not guessed",
  options: { preserveDangerousAllow?: boolean } = {},
): BashGateDecision {
  return policyDecision(
    "dangerous",
    options.preserveDangerousAllow || policies.dangerous === "deny"
      ? policies
      : { ...policies, dangerous: "ask" },
    reason,
    segment,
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
  variables?: ShellVariables,
  cdDepth = 0,
  context?: WorkspaceDecisionContext,
): BashGateDecision {
  const decisionContext = context ?? createWorkspaceDecisionContext();
  const c = (command ?? "").trim();
  // Quote removal in the scanner is lossy. If the original command contains
  // a single quote, disable parameter expansion everywhere in this decision
  // so mixed quoted/unquoted references cannot be mistaken for one path.
  let expansionVariables = c.includes("'")
    ? withoutPathVariableExpansion(variables)
    : variables;
  if (c.includes('"'))
    expansionVariables = withoutQuotedTildeExpansion(expansionVariables);
  // A leading cd changes the directory used to inspect its remainder. Keep
  // the resolved target (including symlink resolution), rather than the
  // original cwd. A target outside the workspace still goes through the
  // ordinary dangerous-scope decision for the cd head; its remainder is
  // independently checked against the new directory.
  if (!skipLeadingCdChain && cwd && /^cd(\s|$)/.test(c)) {
    const cdWorkspaceRoot = resolveWorkspacePath(
      ".",
      workspaceRoot ?? cwd,
      decisionContext,
    );
    const previousCwd = resolveWorkspacePath(".", cwd, decisionContext);
    const cdHead = c.split(/\s*(?:&&|;|\n)/)[0];
    // cdArgument/resolveCdTarget perform the actual expansion and fail
    // closed for unsupported quoting or parameter forms. Do not reject all
    // quoted/$ targets here: known variables are precisely the common case.
    const cdSegments = scanBashSegments(cdHead);
    const resolvedCdTarget = resolveCdTarget(
      c,
      cwd,
      oldPwd,
      expansionVariables,
      decisionContext,
    );
    if (cdSegments?.length === 1 && resolvedCdTarget === null)
      return unsupportedCdChainDecision(cdHead, policies);
    if (
      cdSegments !== null &&
      cdSegments.length === 1 &&
      resolvedCdTarget !== null
    ) {
      const chain = stripLeadingCdChain(c);
      if (chain === null) return unsupportedCdChainDecision(cdHead, policies);
      const remainder = chain.text;
      // Update PWD/OLDPWD only when the directory is proven to exist. A
      // failed cd in a ;/newline chain leaves both unchanged; an && chain
      // may skip its immediate remainder, while any later ; segment still
      // observes the old state.
      const cdMetadataScan = scanBashSegmentsDetailed(c, true);
      const cdRawHead =
        cdMetadataScan.kind === "segments"
          ? (cdMetadataScan.rawSegments?.[0] ?? cdHead)
          : cdHead;
      const cdHeadExpanded = expandShellSegment(cdRawHead, {
        cwd,
        oldPwd,
        env: process.env,
        variables: expansionVariables,
        budget: decisionContext.expansion,
      });
      const cdHeadRedirectsSafe =
        cdHeadExpanded !== null &&
        shellRedirectsAllowState(cdHeadExpanded.redirects);
      if (!cdHeadRedirectsSafe) {
        return shellStateFlowDecision(
          policies,
          cdHead,
          "bash whitelist: cd redirection could not be proven safe; refusing to reuse its directory state",
        );
      }
      const cdStateProven =
        isDirectory(resolvedCdTarget) && cdHeadRedirectsSafe;
      const previousPwd = getShellVariable("PWD", {
        cwd,
        oldPwd,
        env: process.env,
        variables: expansionVariables,
      });
      const previousPwdValue = previousPwd.set ? previousPwd.value : null;
      const remainderCwd = cdStateProven ? resolvedCdTarget : previousCwd;
      const remainderOldPwd = cdStateProven ? previousPwdValue : oldPwd;
      if (
        chain.separator === "&&" &&
        !cdStateProven &&
        shellConditionalPrefixHasState(remainder)
      ) {
        // The first remainder command is conditional on this cd. If the cd
        // cannot be proven to succeed, do not let a skipped assignment leak
        // into a later ;/newline segment.
        return shellStateFlowDecision(
          policies,
          cdHead,
          "bash whitelist: a failed or unproven cd skips the && remainder; refusing to commit its state",
        );
      }
      const remainderVariables = cloneShellVariables(expansionVariables);
      if (cdStateProven) {
        setShellVariable(remainderVariables, "PWD", resolvedCdTarget);
        setShellVariable(
          remainderVariables,
          "OLDPWD",
          previousPwdValue ?? undefined,
        );
      }
      if (
        isWithinWorkspace(cdWorkspaceRoot, resolvedCdTarget, decisionContext)
      ) {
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
          remainderVariables,
          cdDepth + 1,
          decisionContext,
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
        expansionVariables,
        cdDepth + 1,
        decisionContext,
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
        remainderVariables,
        cdDepth + 1,
        decisionContext,
      );
      return mergeCdChainDecisions(cdDecision, remainderDecision);
    }
  }

  // Strip only structurally identified IO_NUMBER stderr dups. The native
  // scanner then parses every remaining redirection and validates its actual
  // target; embedded literals such as `cat2>&1` and `foo2>&1/...` stay intact.
  const withoutStderrRedirect = stripSafeStderrRedirects(command ?? "");
  const scan = scanBashSegmentsDetailed(withoutStderrRedirect, true);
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
  const heredocLaterStateUse = scan.segments
    .slice(1)
    .some((later) => /[$~]/.test(later) || /(?:^|[;\n])\s*cd\b/.test(later));
  if (
    heredocLaterStateUse &&
    scan.heredocMutations &&
    scan.heredocMutations.length > 0
  ) {
    // Expanding heredoc bodies can mutate parameters before later commands.
    // The body is data to this gate, so do not guess the resulting state.
    const decision = shellStateFlowDecision(
      policies,
      scan.segments[0] ?? c,
      "bash whitelist: an expanding heredoc mutates a parameter; refusing to reuse shell state afterward",
    );
    if (decision.kind === "block") return decision;
    firstAsk = decision;
  }
  // Pure ;/newline chains execute state changes unconditionally. A pure &&
  // chain is also sound: a later segment runs only if every earlier state
  // change ran. Mixed &&/; and every || chain need an explicit prompt.
  const rawSegments = scan.rawSegments ?? scan.segments;
  const separators = scan.separators ?? scan.segments.map(() => null);
  const hasAnd = separators.includes("&&");
  const hasOr = separators.includes("||");
  const hasSemi = separators.some((s) => s === ";" || s === "\n");
  const trackAssignments = !hasOr && (!hasAnd || !hasSemi);
  // Clone once per invocation, not once per non-state segment. The null
  // prototype also makes __proto__ a normal shell variable.
  let activeVariables: ShellVariables = cloneShellVariables(expansionVariables);
  let currentCwd = cwd;
  let currentOldPwd = oldPwd;
  const boundaryCwd = workspaceRoot ?? cwd;
  // True when any segment was allowed BY POLICY under the dangerous
  // scope (dangerous: allow) — carried onto the final allow decision for
  // the dangerous-call flagging (see recordDangerousCall call sites).
  let dangerousAutoAllow = false;
  let tmpDeleteAutoAllow = false;
  let previousSegmentContext: {
    raw: string;
    flattened: string;
    cwd: string | undefined;
    oldPwd: string | null;
    variables: ShellVariables;
    /** Expanded argv from this segment, reused for mutation inspection. */
    words?: InspectWord[];
  } | null = null;
  for (
    let segmentIndex = 0;
    segmentIndex < scan.segments.length;
    segmentIndex++
  ) {
    const segment = scan.segments[segmentIndex];
    const rawSegment = rawSegments[segmentIndex] ?? segment;
    const predecessorContext = previousSegmentContext;
    previousSegmentContext = {
      raw: rawSegment,
      flattened: segment,
      cwd: currentCwd,
      oldPwd: currentOldPwd,
      // Only an && successor can inspect this predecessor's pre-state.
      // Sequential ;/newline updates can therefore mutate the owned map
      // without cloning the accumulated variable record each time.
      variables:
        separators[segmentIndex] === "&&" &&
        shellAndPredecessorNeedsVariables(rawSegment, segment)
          ? cloneShellVariables(activeVariables)
          : activeVariables,
    };
    // ln can replace a symlink between two path checks in one shell chain.
    // The gate does not execute the chain, so it cannot refresh the filesystem
    // proof itself: once such a mutation is present, fail closed for later
    // path canonicalization instead of reusing a stale decision-local entry.
    if (
      predecessorContext &&
      segmentMayRunLn(
        predecessorContext.raw,
        predecessorContext.words,
        predecessorContext.cwd,
        predecessorContext.oldPwd,
        predecessorContext.variables,
        decisionContext.expansion,
      )
    ) {
      decisionContext.paths.invalidated = true;
      markLnMutationScope(decisionContext, predecessorContext.raw);
    }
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
    if (shellMutationAffectsLater(rawSegments, segmentIndex)) {
      const decision = shellStateFlowDecision(
        policies,
        segment,
        "bash whitelist: parameter assignment mutation is not modeled; refusing to reuse the variable afterward",
      );
      if (decision.kind === "block") return decision;
      if (!firstAsk) firstAsk = decision;
      continue;
    }
    const stateCandidate =
      isShellStateCandidate(rawSegment) || isShellStateCandidate(segment);
    const flatCommand = segment.trim().split(/\s+/)[0] ?? "";
    const wrapperWords = segment.trim().split(/\s+/);
    let wrapperIndex = 1;
    while (wrapperWords[wrapperIndex]?.startsWith("-")) wrapperIndex++;
    const wrapperName = wrapperWords[wrapperIndex] ?? "";
    const wrapperPrintfAssignment =
      wrapperName === "printf" &&
      wrapperWords
        .slice(wrapperIndex + 1)
        .some((word) => word === "-v" || word.startsWith("--assign"));
    if (
      (flatCommand === "command" || flatCommand === "builtin") &&
      ([
        "cd",
        "export",
        "unset",
        "declare",
        "typeset",
        "readonly",
        "local",
        "set",
        "shopt",
        "alias",
        "unalias",
        "let",
        "read",
        "readarray",
        "mapfile",
        "source",
        ".",
        "eval",
        "time",
      ].includes(wrapperName) ||
        wrapperPrintfAssignment)
    ) {
      const decision = shellStateFlowDecision(
        policies,
        segment,
        "bash whitelist: command/builtin wrapper around a shell-state builtin needs approval",
      );
      if (decision.kind === "block") return decision;
      if (!firstAsk) firstAsk = decision;
      continue;
    }
    const flatCommandName = inspectionCommandName(flatCommand);
    const flatBaseCommand = flatCommandName.startsWith("/")
      ? commandBaseName(flatCommandName)
      : flatCommandName;
    const inspectedCommand =
      Object.prototype.hasOwnProperty.call(PREFIX_ARG_SPECS, flatBaseCommand) &&
      flatBaseCommand !== "awk";
    const wrappedCommand = ["command", "builtin", "env"].includes(
      flatBaseCommand,
    );
    const needsExpandedWords =
      stateCandidate ||
      flatCommand === "cd" ||
      flatBaseCommand === "awk" ||
      flatBaseCommand === "sh" ||
      flatBaseCommand === "bash" ||
      flatCommand === "!" ||
      flatCommand.includes("$") ||
      isFindCommand(flatCommand) ||
      isLnCommand(flatCommand) ||
      wrappedCommand ||
      (pp?.policy !== "allow" && inspectedCommand);
    const needsRedirectInspection = /[<>]/.test(rawSegment);
    const expanded =
      needsExpandedWords || needsRedirectInspection
        ? expandShellSegment(rawSegment, {
            cwd: currentCwd ?? process.cwd(),
            oldPwd: currentOldPwd,
            env: process.env,
            variables: activeVariables,
            budget: decisionContext.expansion,
          })
        : null;
    const expansionFailed =
      (needsExpandedWords || needsRedirectInspection) && expanded === null;
    const inspectionWords =
      needsExpandedWords && expanded ? expanded.words : undefined;
    // Reuse the exact argv for the predecessor's ln/find mutation walk.  This
    // avoids a second expansion (and a second glob) at the next segment.
    if (previousSegmentContext) previousSegmentContext.words = expanded?.words;
    const stateWords =
      expanded?.words ??
      (stateCandidate ? segment.split(/\s+/).filter(Boolean) : []);
    const pipelineSegment =
      separators[segmentIndex] === "|" ||
      (segmentIndex > 0 && separators[segmentIndex - 1] === "|");
    if (
      pipelineSegment &&
      segmentMayRunLn(
        rawSegment,
        expanded?.words ?? inspectionWords,
        currentCwd,
        currentOldPwd,
        activeVariables,
        decisionContext.expansion,
      )
    ) {
      // Pipeline elements run concurrently, including a final ln with no
      // subsequent shell segment to invalidate an earlier reader's proof.
      markLnMutationScope(decisionContext, rawSegment);
    }
    // A pipeline element runs in a subshell. Never carry an assignment from
    // one element into another, or out of the pipeline.
    const stateRedirectSafe =
      expanded !== null && shellRedirectsAllowState(expanded.redirects);
    const andPredecessorMayFail =
      segmentIndex > 0 &&
      separators[segmentIndex - 1] === "&&" &&
      predecessorContext !== null &&
      shellAndPredecessorMayFail(
        predecessorContext.raw,
        predecessorContext.flattened,
        predecessorContext.cwd,
        predecessorContext.oldPwd,
        predecessorContext.variables,
        decisionContext,
      );
    // Do not mutate the sequential map until all conditional/pipeline
    // barriers have accepted this assignment. assignmentSegmentVariables
    // stages its updates and commits them only after validating every word.
    const canCommitAssignment =
      stateCandidate &&
      trackAssignments &&
      !pipelineSegment &&
      !andPredecessorMayFail &&
      expanded?.hasCommandWord !== true &&
      stateRedirectSafe;
    const assignmentVariables = canCommitAssignment
      ? assignmentSegmentVariables(
          stateWords,
          activeVariables,
          decisionContext.expansion,
        )
      : null;
    if (
      stateCandidate &&
      (!trackAssignments ||
        pipelineSegment ||
        andPredecessorMayFail ||
        !assignmentVariables ||
        expanded?.hasCommandWord === true ||
        !stateRedirectSafe)
    ) {
      const decision = shellStateFlowDecision(
        policies,
        segment,
        pipelineSegment
          ? "bash whitelist: assignments in a pipeline are branch-local and need approval"
          : andPredecessorMayFail
            ? "bash whitelist: a preceding && command or redirection may fail, so the assignment is not committed"
            : "bash whitelist: shell state change has an unsupported value or redirection; refusing to commit it",
      );
      if (decision.kind === "block") return decision;
      if (!firstAsk) firstAsk = decision;
      continue;
    }
    if (assignmentVariables) {
      activeVariables = assignmentVariables;
      // A standalone assignment has no command to execute. Preserve an
      // explicit ask policy, but do not send the assignment itself through
      // the dangerous-command scope.
      if (pp?.policy !== "ask") continue;
    }
    if (expansionFailed) {
      const decision = shellStateFlowDecision(
        policies,
        segment,
        "bash whitelist: shell word expansion could not be proven before option/path parsing",
      );
      if (decision.kind === "block") return decision;
      if (!firstAsk) firstAsk = decision;
      const inspectFailedCommand =
        segment.includes("$") || segment.includes("-exec");
      // A failed expansion must not hide a later denied command. Fall through
      // to classification for variable-bearing and exec-bearing forms; other
      // commands keep the original fail-closed early return.
      if (!inspectFailedCommand) continue;
    }
    let redirectNote: string | null = null;
    if (expanded) {
      for (const redirect of expanded.redirects) {
        if (
          !redirect.input ||
          redirect.hereString ||
          redirect.hereDoc ||
          redirect.fdDup ||
          !redirect.target
        )
          continue;
        const note = checkPathArg(
          redirect.target,
          currentCwd,
          "read",
          boundaryCwd,
          activeVariables,
          false,
          decisionContext,
        );
        if (note) {
          redirectNote = note;
          break;
        }
      }
    }
    // A cd in a later segment is also a state change. Resolve it with the
    // same tracked PWD/OLDPWD map used by parameter expansion, and only
    // advance the state when the target directory is proven to exist.
    const cdCommand = segment.trim().replace(/^(?:!\s+)+/, "");
    const cdSegment =
      (inspectionWords?.[0]?.text ??
        cdCommand.trim().split(/\s+/)[0] ??
        flatCommand) === "cd";
    if (cdSegment && currentCwd) {
      const target = resolveCdTarget(
        rawSegment,
        currentCwd,
        currentOldPwd,
        activeVariables,
        decisionContext,
      );
      if (target === null)
        return unsupportedCdChainDecision(rawSegment, policies);
      const previousCwd = currentCwd;
      const proven = isDirectory(target);
      const cdRedirectSafe =
        expanded !== null && shellRedirectsAllowState(expanded.redirects);
      if (!cdRedirectSafe) {
        const decision = shellStateFlowDecision(
          policies,
          rawSegment,
          `bash whitelist: cd redirection could not be proven safe${redirectNote ? `: ${redirectNote}` : ""}`,
        );
        if (decision.kind === "block") return decision;
        if (!firstAsk) firstAsk = decision;
        continue;
      }
      const previousPwd = getShellVariable("PWD", {
        cwd: previousCwd,
        oldPwd: currentOldPwd,
        env: process.env,
        variables: activeVariables,
      });
      const previousPwdValue = previousPwd.set ? previousPwd.value : null;
      const cdFollowsAnd =
        segmentIndex > 0 && separators[segmentIndex - 1] === "&&";
      const cdFollowsOr =
        segmentIndex > 0 && separators[segmentIndex - 1] === "||";
      const cdPredecessorMayFail =
        cdFollowsAnd &&
        predecessorContext !== null &&
        shellAndPredecessorMayFail(
          predecessorContext.raw,
          predecessorContext.flattened,
          predecessorContext.cwd,
          predecessorContext.oldPwd,
          predecessorContext.variables,
          decisionContext,
        );
      if (pipelineSegment || cdFollowsOr || cdPredecessorMayFail) {
        const decision = shellStateFlowDecision(
          policies,
          rawSegment,
          "bash whitelist: conditional or pipeline cd does not prove persistent directory state",
        );
        if (decision.kind === "block") return decision;
        if (!firstAsk) firstAsk = decision;
        continue;
      }
      if (proven && cdRedirectSafe) {
        currentCwd = target;
        currentOldPwd = previousPwdValue;
        // The invocation owns this map; an && successor received a snapshot
        // before this cd mutation when it may need the predecessor state.
        setShellVariable(activeVariables, "PWD", target);
        setShellVariable(
          activeVariables,
          "OLDPWD",
          previousPwdValue ?? undefined,
        );
      }
      if (pp?.policy === "allow" && pp.source === "session" && pp.exact) {
        dangerousAutoAllow = true;
        continue;
      }
      if (pp?.policy === "ask" && !firstAsk)
        firstAsk = prefixAskDecision(rawSegment, pp);
      if (
        !isWithinWorkspace(
          boundaryCwd ?? currentCwd,
          target,
          decisionContext,
        ) ||
        redirectNote
      ) {
        const decision = policyDecision(
          "dangerous",
          policies,
          scopeBaseReason("dangerous", rawSegment, redirectNote ?? undefined),
          rawSegment,
        );
        if (decision.kind === "block") return decision;
        if (decision.kind === "ask") {
          if (!firstAsk) firstAsk = decision;
        } else if (decision.dangerousAutoAllow) {
          dangerousAutoAllow = true;
        }
      }
      continue;
    }
    // The boundary inspection runs whenever NO explicit `allow` prefix
    // policy covers the segment (see classifySegment / scopeBaseReason).
    const cls = redirectNote
      ? "dangerous"
      : classifySegment(segment, prefixes, policies, {
          cwd: currentCwd,
          oldPwd: currentOldPwd,
          workspaceCwd: boundaryCwd,
          explicitAllow: pp?.policy === "allow",
          variables: activeVariables,
          words: inspectionWords,
          context: decisionContext,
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
      !redirectNote &&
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
        : (redirectNote ??
          safePrefixBoundaryNote(
            segment,
            currentCwd,
            0,
            boundaryCwd,
            activeVariables,
            inspectionWords,
            decisionContext,
          ) ??
          null);
    const decision = policyDecision(
      cls,
      policies,
      scopeBaseReason(cls, segment, boundaryNote, inspectionWords),
      segment,
    );
    if (decision.kind === "block") {
      const lnDecision = lnMutationScopeDecision(policies, decisionContext);
      // A ln-scope decision may be an explicit dangerous allow, but it must
      // never downgrade a block from another scope (for example python=deny).
      return lnDecision?.kind === "block" ? lnDecision : decision;
    }
    if (decision.kind === "ask") {
      if (!firstAsk) firstAsk = decision;
      continue;
    }
    // scope allow — an `ask` prefix policy still downgrades it to a prompt.
    if (decision.dangerousAutoAllow) dangerousAutoAllow = true;
    if (pp?.policy === "ask" && !firstAsk)
      firstAsk = prefixAskDecision(segment, pp);
  }
  const lnMutationDecision = lnMutationScopeDecision(policies, decisionContext);
  if (lnMutationDecision) {
    if (lnMutationDecision.kind === "block") return lnMutationDecision;
    if (lnMutationDecision.kind === "ask" && !firstAsk)
      firstAsk = lnMutationDecision;
    if (lnMutationDecision.dangerousAutoAllow) dangerousAutoAllow = true;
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
