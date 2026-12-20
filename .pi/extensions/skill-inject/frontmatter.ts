// Minimal YAML frontmatter parser — enough for the fields little-coder uses.
// No external deps. The original Python mirror of this behavior
// (skill/loader.py::_parse_skill_file) lives upstream and is not in this
// repo; this module is the canonical parser here.

export interface Frontmatter {
  [key: string]: string | string[] | number | boolean | undefined;
}

export interface ParsedSkill {
  frontmatter: Frontmatter;
  body: string;
  /**
   * Frontmatter lines that looked like `key: value` but failed to parse and
   * were skipped. Empty for well-formed frontmatter. Loaders surface these
   * via console.debug so a dropped key is never silent (see loadSkills /
   * skill-catalog).
   */
  warnings: string[];
}

// A skipped line that resembles a mapping entry (unquoted token before the
// first colon, not a `#` comment). Used to turn silent key-drops into a
// diagnostic without warning on blank lines, comments, or list items.
const LOOKS_LIKE_KEY = /^[^#\s:][^:]*:/;

export function parseSkillFile(text: string): ParsedSkill | null {
  // Line-ending agnostic: checkouts with core.autocrlf=true (or hand-edited
  // Windows skill files) must parse identically to LF. Without this, each
  // line keeps a trailing \r and the key regex below cannot match it (JS `.`
  // excludes \r, and `$` without /m only matches end-of-input), so every key
  // except the last (whose \r is eaten by the block trim) is silently lost.
  const normalized = text.replace(/\r\n?/g, "\n");
  const parts = normalized.split("---");
  if (parts.length < 3) return null;
  const fmText = parts[1].trim();
  const body = parts.slice(2).join("---").trim();
  const fm: Frontmatter = {};
  const warnings: string[] = [];
  const lines = fmText.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(/^(\w[\w_-]*)\s*:\s*(.*)$/);
    if (!m) {
      if (line.trim() && LOOKS_LIKE_KEY.test(line)) {
        warnings.push(`unparsed frontmatter line: ${JSON.stringify(line)}`);
      }
      i++;
      continue;
    }
    const key = m[1].trim();
    let val = m[2].trim();
    let multiLine = false;
    // Handle multi-line flow arrays: value starts with "[" but doesn't end with "]"
    // OR value is empty and next lines contain a flow array
    if (val === "" || (val.startsWith("[") && !val.endsWith("]"))) {
      let collected = val;
      i++;
      while (i < lines.length && !collected.endsWith("]")) {
        const nextLine = lines[i].trim();
        // Stop if we hit another key: value line
        if (
          nextLine &&
          !nextLine.startsWith("[") &&
          nextLine.includes(":") &&
          !nextLine.startsWith("-")
        ) {
          break;
        }
        collected += " " + nextLine;
        i++;
      }
      collected = collected.trim();
      if (collected.startsWith("[") && collected.endsWith("]")) {
        val = collected;
        multiLine = true;
      } else if (val === "") {
        // Couldn't find array, val stays empty
      } else {
        val = collected;
      }
    }
    if (val.startsWith("[") && val.endsWith("]")) {
      fm[key] = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter((s) => s.length > 0);
    } else if (/^-?\d+$/.test(val)) {
      fm[key] = parseInt(val, 10);
    } else if (val === "true" || val === "false") {
      fm[key] = val === "true";
    } else {
      fm[key] = val;
    }
    // Only increment if multi-line didn't already advance i past the next key
    if (!multiLine) {
      i++;
    }
  }
  return { frontmatter: fm, body, warnings };
}
