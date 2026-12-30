// @generated — DO NOT EDIT. Source: packages/shared/html-to-markdown.ts
/**
 * Dependency-free HTML-to-Markdown conversion for the vendored package.
 *
 * Turndown is deliberately not installed by little-coder. This fallback uses
 * parse5 (already a Plannotator dependency) and keeps unsupported markup as
 * text rather than dropping it. Conversion is bounded; if the input or the
 * rendered result exceeds the budget, the original HTML is returned verbatim
 * so no content is lost.
 */
import * as parse5 from "parse5";

const MAX_SOURCE_CHARS = 10 * 1024 * 1024;
const MAX_MARKDOWN_CHARS = 10 * 1024 * 1024;
const MAX_DEPTH = 100;
const MAX_NODES = 100_000;
const SKIPPED_TAGS = new Set([
  "head",
  "noscript",
  "script",
  "style",
  "template",
  "title",
]);

interface HtmlAttribute {
  name: string;
  value: string;
}

interface HtmlNode {
  nodeName?: string;
  tagName?: string;
  value?: string;
  attrs?: HtmlAttribute[];
  childNodes?: HtmlNode[];
}

interface RenderContext {
  nodes: number;
  overflow: boolean;
  protectedChunks: string[];
}

/** Small compatibility surface for callers that used the old stub export. */
export const TurndownService = class {
  turndown(html: string): string {
    return htmlToMarkdown(html);
  }
  use(_plugin: unknown): any {
    return this;
  }
  remove(_tags: string[]): void {}
} as any;

/**
 * Convert HTML to Markdown without throwing on malformed or very large input.
 * The verbatim fallback is intentional: it is safer than returning an empty
 * string (or undefined) when a document cannot be converted within budget.
 */
export function htmlToMarkdown(html: string): string {
  let source: string;
  try {
    source = typeof html === "string" ? html : String(html ?? "");
  } catch {
    return "";
  }
  if (!source) return "";
  // Do not hand an unbounded string to the parser. Returning the source is a
  // lossless degradation and still gives callers a valid string for .trim().
  if (source.length > MAX_SOURCE_CHARS) return source;

  try {
    const isDocument = /<!doctype\s+html|<html(?:\s|>)|<head(?:\s|>)|<body(?:\s|>)/i.test(source);
    const tree = (isDocument
      ? parse5.parse(source)
      : parse5.parseFragment(source)) as unknown as HtmlNode;
    const root = isDocument ? findFirstElement(tree, "body") ?? tree : tree;
    const context: RenderContext = { nodes: 0, overflow: false, protectedChunks: [] };
    const rendered = renderNodes(root.childNodes ?? [root], context, 0);
    if (context.overflow || rendered.length > MAX_MARKDOWN_CHARS) return source;

    const markdown = restoreProtectedChunks(cleanMarkdown(rendered), context.protectedChunks);
    return markdown.length <= MAX_MARKDOWN_CHARS ? markdown : source;
  } catch {
    // parse5 normally recovers from malformed HTML. If it cannot, retain the
    // original document instead of losing the annotation content.
    return source;
  }
}

function findFirstElement(root: HtmlNode, tagName: string): HtmlNode | null {
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if (++visited > MAX_NODES) return null;
    if (node.tagName?.toLowerCase() === tagName) return node;
    const children = node.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return null;
}

function renderNodes(nodes: HtmlNode[], context: RenderContext, depth: number): string {
  const parts: string[] = [];
  let length = 0;
  for (const node of nodes) {
    if (context.overflow) break;
    const part = renderNode(node, context, depth);
    if (!part) continue;
    parts.push(part);
    length += part.length;
    if (length > MAX_MARKDOWN_CHARS) {
      context.overflow = true;
      break;
    }
  }
  return parts.join("");
}

function renderNode(node: HtmlNode, context: RenderContext, depth: number): string {
  if (context.overflow) return "";
  if (depth > MAX_DEPTH || ++context.nodes > MAX_NODES) {
    context.overflow = true;
    return "";
  }

  if (node.nodeName === "#text") {
    const text = (node.value ?? "").replace(/\s+/g, " ");
    return escapeText(text);
  }
  if (node.nodeName === "#comment" || node.nodeName === "#documentType") return "";

  const tag = node.tagName?.toLowerCase();
  if (!tag) return renderNodes(node.childNodes ?? [], context, depth + 1);
  if (SKIPPED_TAGS.has(tag)) return "";

  switch (tag) {
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const level = Number(tag[1]);
      const content = renderNodes(node.childNodes ?? [], context, depth + 1).trim();
      return content ? block(`${"#".repeat(level)} ${content}`) : "";
    }
    case "p":
    case "div":
    case "section":
    case "article":
    case "main":
    case "header":
    case "footer":
    case "aside":
    case "figure":
    case "figcaption":
    case "dl":
    case "dt":
    case "dd":
      return block(renderNodes(node.childNodes ?? [], context, depth + 1));
    case "strong":
    case "b":
      return wrap("**", renderNodes(node.childNodes ?? [], context, depth + 1));
    case "em":
    case "i":
      return wrap("*", renderNodes(node.childNodes ?? [], context, depth + 1));
    case "del":
    case "s":
    case "strike":
      return wrap("~~", renderNodes(node.childNodes ?? [], context, depth + 1));
    case "code":
      return renderInlineCode(node, context);
    case "pre":
      return renderPre(node, context);
    case "a":
      return renderLink(node, context, depth);
    case "img":
      return renderImage(node);
    case "ul":
      return renderList(node, context, depth, false);
    case "ol":
      return renderList(node, context, depth, true);
    case "li":
      // A stray li is still useful as a bullet when malformed HTML contains one.
      return renderListItem(node, context, depth, `- `);
    case "blockquote":
      return renderBlockquote(node, context, depth);
    case "table":
      return renderTable(node, context, depth);
    case "br":
      return "  \n";
    case "hr":
      return "\n\n---\n\n";
    case "input": {
      const type = attr(node, "type")?.toLowerCase();
      if (type === "checkbox") return attr(node, "checked") !== undefined ? "[x]" : "[ ]";
      return attr(node, "value") ?? "";
    }
    case "html":
    case "body":
      return renderNodes(node.childNodes ?? [], context, depth + 1);
    default:
      // Unknown/inline elements are transparent. Their text and child markup
      // remain available instead of disappearing as they would in a naive
      // tag-stripping fallback.
      return renderNodes(node.childNodes ?? [], context, depth + 1);
  }
}

function attr(node: HtmlNode, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return node.attrs?.find((attribute) => attribute.name.toLowerCase() === wanted)?.value;
}

function escapeText(text: string): string {
  return text.replace(/([\\`*_[\]])/g, "\\$1");
}

function wrap(marker: string, content: string): string {
  return content ? `${marker}${content}${marker}` : "";
}

function block(content: string): string {
  const trimmed = content.trim();
  return trimmed ? `\n\n${trimmed}\n\n` : "";
}

function textContent(node: HtmlNode, context: RenderContext): string {
  const stack = [node];
  const parts: string[] = [];
  while (stack.length) {
    if (context.overflow || ++context.nodes > MAX_NODES) {
      context.overflow = true;
      break;
    }
    const current = stack.pop()!;
    if (current.nodeName === "#text") parts.push(current.value ?? "");
    const children = current.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return parts.join("");
}

function renderInlineCode(node: HtmlNode, context: RenderContext): string {
  const code = textContent(node, context).replace(/\s+/g, " ");
  if (context.overflow) return "";
  const fence = codeFence(code, 1);
  const padding = code.startsWith("`") || code.endsWith("`") || code.startsWith(" ") || code.endsWith(" ") ? " " : "";
  return protect(`${fence}${padding}${code}${padding}${fence}`, context);
}

function renderPre(node: HtmlNode, context: RenderContext): string {
  const code = textContent(node, context).replace(/^\n/, "");
  if (context.overflow) return "";
  const codeElement = findFirstElement(node, "code");
  const className = codeElement ? attr(codeElement, "class") ?? "" : "";
  const language = /(?:language|lang)-([^\s]+)/i.exec(className)?.[1] ?? "";
  const fence = codeFence(code);
  const body = code.endsWith("\n") ? code : `${code}\n`;
  return `\n\n${protect(`${fence}${language}\n${body}${fence}`, context)}\n\n`;
}

function codeFence(code: string, minimum = 3): string {
  let longest = 0;
  for (const match of code.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return "`".repeat(Math.max(minimum, longest + 1));
}

function renderLink(node: HtmlNode, context: RenderContext, depth: number): string {
  const href = attr(node, "href");
  const label = renderNodes(node.childNodes ?? [], context, depth + 1).trim();
  if (!href) return label;
  const text = label || href;
  const destination = href.replace(/ /g, "%20").replace(/\)/g, "%29");
  return `[${text}](${destination})`;
}

function renderImage(node: HtmlNode): string {
  const src = attr(node, "src");
  const alt = attr(node, "alt") ?? "";
  if (!src) return escapeText(alt);
  const title = attr(node, "title");
  const suffix = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
  return `![${escapeText(alt)}](${src.replace(/ /g, "%20").replace(/\)/g, "%29")}${suffix})`;
}

function renderList(node: HtmlNode, context: RenderContext, depth: number, ordered: boolean): string {
  const children = node.childNodes ?? [];
  const items = children.filter((child) => child.tagName?.toLowerCase() === "li");
  if (!items.length) return renderNodes(children, context, depth + 1);

  const start = Number.parseInt(attr(node, "start") ?? "1", 10);
  const first = Number.isFinite(start) ? start : 1;
  const parts = items.map((item, index) =>
    renderListItem(item, context, depth + 1, ordered ? `${first + index}. ` : "- "),
  );
  // Preserve unusual non-li content rather than silently discarding it.
  const other = children.filter(
    (child) =>
      child.tagName?.toLowerCase() !== "li" &&
      !(child.nodeName === "#text" && !(child.value ?? "").trim()),
  );
  const leading = renderNodes(other, context, depth + 1).trim();
  return [leading, ...parts].filter(Boolean).join("\n");
}

function renderListItem(
  node: HtmlNode,
  context: RenderContext,
  depth: number,
  marker: string,
): string {
  const children = node.childNodes ?? [];
  const nestedLists = children.filter((child) => ["ul", "ol"].includes(child.tagName?.toLowerCase() ?? ""));
  const checkbox = children.find(
    (child) => child.tagName?.toLowerCase() === "input" && attr(child, "type")?.toLowerCase() === "checkbox",
  );
  const ownNodes = children.filter(
    (child) => !nestedLists.includes(child) && child !== checkbox,
  );
  let own = renderNodes(ownNodes, context, depth + 1)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (checkbox) own = `[${attr(checkbox, "checked") !== undefined ? "x" : " "}]${own ? ` ${own}` : ""}`;
  const nested = nestedLists
    .map((list) => renderList(list, context, depth + 1, list.tagName?.toLowerCase() === "ol"))
    .filter(Boolean)
    .join("\n");
  const continuation = " ".repeat(marker.length);
  const indentedOwn = own.replace(/\n/g, `\n${continuation}`);
  let result = own ? `${marker}${indentedOwn}` : marker.trimEnd();
  if (nested) {
    const indentedNested = nested
      .split("\n")
      .map((line) => `${continuation}${line}`)
      .join("\n");
    result += `${own ? "\n" : ""}${indentedNested}`;
  }
  return result;
}

function renderBlockquote(node: HtmlNode, context: RenderContext, depth: number): string {
  const content = renderNodes(node.childNodes ?? [], context, depth + 1)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!content) return "";
  return block(content.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n"));
}

function renderTable(node: HtmlNode, context: RenderContext, depth: number): string {
  const rows: HtmlNode[][] = [];
  const stack = [node];
  let visited = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (++visited > MAX_NODES) {
      context.overflow = true;
      return "";
    }
    if (current.tagName?.toLowerCase() === "tr") {
      const cells = (current.childNodes ?? []).filter((cell) => ["th", "td"].includes(cell.tagName?.toLowerCase() ?? ""));
      if (cells.length) rows.push(cells);
      continue;
    }
    const children = current.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  if (!rows.length) return renderNodes(node.childNodes ?? [], context, depth + 1);

  const width = Math.max(...rows.map((row) => row.length));
  const tableRows = rows.map((row) => {
    const cells = row.map((cell) =>
      renderNodes(cell.childNodes ?? [], context, depth + 1)
        .replace(/\s+/g, " ")
        .trim()
        .replace(/\|/g, "\\|"),
    );
    while (cells.length < width) cells.push("");
    return cells;
  });
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const header = tableRows[0];
  const body = tableRows.slice(1);
  return block([line(header), line(Array(width).fill("---")), ...body.map(line)].join("\n"));
}

function protect(value: string, context: RenderContext): string {
  const index = context.protectedChunks.push(value) - 1;
  return `\u0000${index}\u0000`;
}

function cleanMarkdown(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function restoreProtectedChunks(value: string, chunks: string[]): string {
  return value.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => chunks[Number(index)] ?? "");
}

export default TurndownService;
