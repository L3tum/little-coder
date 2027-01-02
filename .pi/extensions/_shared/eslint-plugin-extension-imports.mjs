// Local ESLint plugin enforcing the repo's extension-import boundary
// (mechanically-enforced edge policy for .pi/extensions):
//
//   1. `no-cross-extension-import` — a production file inside one extension
//      must not import from another extension's directory. Shared code
//      lives in _shared/ leaves (which import nothing from extensions).
//      Test files (*.test.* / __tests__/) are exempt so tests can white-box
//      or vi.mock neighbouring extensions.
//
//   2. `shared-no-extension-import` — a file in _shared/ must not import
//      from any other extension. This rule is an error: there are no
//      grandfathered upward edges.
//
// SOURCE_EXTENSIONS and ALLOWED_EDGES are the canonical metadata consumed by
// eslint.config.mjs and extension-imports.test.ts. ALLOWED_EDGES contains
// exact "<importer-relative-path>|<specifier>" pairs, so an exception cannot
// silently broaden to another importer or import form. The rules themselves
// are pure (filename + specifier only — no filesystem access).

export const SOURCE_EXTENSIONS = ["ts", "mts", "cts", "js", "mjs", "cjs"];

export const ALLOWED_EDGES = [
  // The vendored footer fork's welcome header is the sole sanctioned
  // cross-extension production edge (branding -> powerline-footer-unified).
  "branding/index.ts|../powerline-footer-unified/welcome.ts",
];

const EXT_ROOT = ".pi/extensions/";

/** @param {string} filename */
function normalizeFilename(filename) {
  return filename.replace(/\\/g, "/");
}

/**
 * Path relative to .pi/extensions/, or null outside that root.
 * @param {string} filename
 * @returns {string | null}
 */
function extensionRelativePath(filename) {
  if (!filename) return null;
  const norm = normalizeFilename(filename);
  const idx = norm.lastIndexOf(EXT_ROOT);
  if (idx === -1) return null;
  return norm.slice(idx + EXT_ROOT.length);
}

/**
 * Extension name owning `filename` ("_shared" counts as an owner), or null.
 * @param {string} filename
 * @returns {string | null}
 */
function ownerOf(filename) {
  const rest = extensionRelativePath(filename);
  if (rest === null) return null;
  const slash = rest.indexOf("/");
  // A bare file directly under .pi/extensions/ is not inside any extension.
  return slash === -1 ? null : rest.slice(0, slash);
}

/**
 * Lexical (no fs) resolution of a relative specifier to a repo-relative path.
 * @param {string} filename
 * @param {string} spec
 */
function resolveSpec(filename, spec) {
  const norm = normalizeFilename(filename);
  const base = norm.slice(0, norm.lastIndexOf("/") + 1);
  let joined = base + spec;
  // Collapse "../" / "./" segments lexically.
  /** @type {string[]} */
  const out = [];
  for (const seg of joined.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  joined = out.join("/");
  return { joined, base };
}

/**
 * Extension directory a relative specifier targets, or null.
 * @param {string} filename
 * @param {string} spec
 * @returns {string | null}
 */
function targetOf(filename, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const { joined } = resolveSpec(filename, spec);
  const idx = joined.lastIndexOf(EXT_ROOT);
  if (idx === -1) return null;
  const rest = joined.slice(idx + EXT_ROOT.length);
  const slash = rest.indexOf("/");
  return slash === -1 ? null : rest.slice(0, slash);
}

/**
 * True for test sources, which may reach across the boundary on purpose.
 * @param {string} filename
 */
function isTestFile(filename) {
  const norm = normalizeFilename(filename);
  return /\.test\.[cm]?[jt]sx?$/.test(norm) || norm.includes("/__tests__/");
}

/**
 * True when this exact importer/specifier pair is allowed. Canonical
 * ALLOWED_EDGES entries use the exact edge form; path fragments remain
 * supported for callers of the standalone rule's legacy `allow` option.
 */
/**
 * @param {string} filename
 * @param {string} spec
 * @param {string} joined
 * @param {string[] | undefined} allow
 */
function isAllowed(filename, spec, joined, allow) {
  const relative = extensionRelativePath(filename);
  const edge = relative === null ? null : `${relative}|${spec}`;
  return (allow ?? []).some((entry) => {
    if (entry.includes("|")) return entry === edge;
    const needle = entry.endsWith("/")
      ? entry
      : entry.replace(/\.[cm]?[jt]sx?$/, "");
    return (
      joined.includes(EXT_ROOT + needle) || joined.includes("/" + needle + ".")
    );
  });
}

/**
 * @param {"cross" | "upward"} direction
 * @param {any} [optsSchema] ESLint's dynamically shaped rule schema.
 * @returns {import("eslint").Rule.RuleModule}
 */
function makeRule(direction, optsSchema) {
  return {
    meta: {
      type: "problem",
      schema: optsSchema ?? [
        {
          type: "object",
          properties: {
            allow: {
              type: "array",
              items: { type: "string" },
              description:
                'Exact "importer|specifier" edges (or legacy extension-relative path fragments) allowed to cross the boundary.',
            },
          },
          additionalProperties: false,
        },
      ],
      messages: {
        cross:
          'Cross-extension import: "{{source}}" reaches into the {{target}} extension from {{owner}}. Shared code belongs in a _shared/ leaf (leaves must not import from extensions); a needed service goes through a documented barrel.',
        upward:
          '_shared/ import of "{{source}}" reaches UP into the {{target}} extension. _shared leaves must not import from extensions — move the needed symbol into a _shared leaf (see _shared/subprocess.ts for the side-table idiom if it carries state).',
      },
    },
    create(context) {
      const options = context.options[0] ?? {};
      const legacyContext = /** @type {{getFilename?: () => string}} */ (
        context
      );
      const filename = context.filename ?? legacyContext.getFilename?.() ?? "";
      const owner = ownerOf(filename);
      if (owner === null || isTestFile(filename)) return {};
      const allow = options.allow ?? ALLOWED_EDGES;

      /**
       * @param {import("eslint").Rule.Node} node
       * @param {unknown} source
       */
      const check = (node, source) => {
        if (typeof source !== "string") return;
        const target = targetOf(filename, source);
        if (target === null) return;
        const { joined } = resolveSpec(filename, source);

        if (direction === "upward") {
          // Rule 2: only _shared importers can violate this.
          if (owner === "_shared" && target !== "_shared") {
            context.report({
              node,
              messageId: "upward",
              data: { source, target },
            });
          }
          return;
        }
        // Rule 1 (direction === "cross"): production extension files only;
        // any other-extension target is a violation unless an allow entry
        // covers the resolved path.
        if (
          owner !== "_shared" &&
          target !== owner &&
          target !== "_shared" &&
          !isAllowed(filename, source, joined, allow)
        ) {
          context.report({
            node,
            messageId: "cross",
            data: { source, target, owner },
          });
        }
      };

      return {
        ImportDeclaration: (node) => check(node, node.source?.value),
        ExportNamedDeclaration: (node) => check(node, node.source?.value),
        ExportAllDeclaration: (node) => check(node, node.source?.value),
        ImportExpression: (node) =>
          check(
            node,
            node.source?.type === "Literal" ? node.source.value : undefined,
          ),
        CallExpression: (node) => {
          if (
            node.callee.type === "Identifier" &&
            node.callee.name === "require" &&
            node.arguments[0]?.type === "Literal"
          )
            check(node, node.arguments[0].value);
        },
      };
    },
  };
}

export default {
  meta: { name: "eslint-plugin-extension-imports", version: "1.0.0" },
  rules: {
    "no-cross-extension-import": makeRule("cross"),
    "shared-no-extension-import": makeRule("upward", []),
  },
};
