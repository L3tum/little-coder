// Local ESLint plugin enforcing the repo's extension-import boundary
// (mechanically-enforced edge policy for .pi/extensions):
//
//   1. `no-cross-extension-import` — a production file inside one extension
//      must not import from another extension's directory. Shared code
//      lives in _shared/ leaves (which import nothing from extensions);
//      a genuinely needed service gets exported through a documented
//      service barrel (today: subagent/api.ts, allowed via `allow`).
//      Test files (*.test.ts / *.test.mjs) are exempt so tests can
//      white-box or vi.mock neighbouring extensions.
//
//   2. `shared-no-extension-import` — a file in _shared/ must not import
//      from any extension (the direction the whole boundary exists to
//      forbid). Shipped as a separate rule so the existing upward edges
//      can be phased out without weakening rule 1; wire as "warn" until
//      they're gone, then "error".
//
// Wiring (one-time, in eslint.config.mjs — currently off-limits to this
// agent as user WIP, so the boundary is enforced meanwhile by
// _shared/extension-imports.test.ts, which runs under `npm test`):
//
//   import extensionImports from "./.pi/extensions/_shared/eslint-plugin-extension-imports.mjs";
//   ...
//   {
//     files: [".pi/extensions/**/*.ts", ".pi/extensions/**/*.mts", ".pi/extensions/**/*.mjs"],
//     plugins: { "extension-imports": extensionImports },
//     rules: {
//       "extension-imports/no-cross-extension-import": ["error", { allow: ["subagent/api"] }],
//       "extension-imports/shared-no-extension-import": "warn",
//     },
//   }
//
// The rules are pure (filename + specifier only — no filesystem access),
// so they behave identically wherever eslint runs.

import path from "node:path";

const EXT_ROOT = ".pi/extensions/";

/** Extension name owning `filename` ("_shared" counts as an owner), or null. */
function ownerOf(filename) {
  if (!filename) return null;
  const norm = filename.split(path.sep).join("/");
  const idx = norm.lastIndexOf(EXT_ROOT);
  if (idx === -1) return null;
  const rest = norm.slice(idx + EXT_ROOT.length);
  const slash = rest.indexOf("/");
  // A bare file directly under .pi/extensions/ is not inside any extension.
  return slash === -1 ? null : rest.slice(0, slash);
}

/** Lexical (no fs) resolution of a relative specifier to a repo-relative path. */
function resolveSpec(filename, spec) {
  const norm = filename.split(path.sep).join("/");
  const base = norm.slice(0, norm.lastIndexOf("/") + 1);
  let joined = base + spec;
  // Collapse "../" / "./" segments lexically.
  const out = [];
  for (const seg of joined.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  joined = out.join("/");
  return { joined, base };
}

/** Extension directory a relative specifier targets, or null. */
function targetOf(filename, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const { joined } = resolveSpec(filename, spec);
  const idx = joined.indexOf(EXT_ROOT);
  if (idx === -1) return null;
  const rest = joined.slice(idx + EXT_ROOT.length);
  const slash = rest.indexOf("/");
  return slash === -1 ? null : rest.slice(0, slash);
}

/** True for test sources, which may reach across the boundary on purpose. */
function isTestFile(filename) {
  const norm = filename.split(path.sep).join("/");
  return /\.test\.[cm]?[jt]sx?$/.test(norm) || norm.includes("/__tests__/");
}

/** True when `joined` (repo-relative target) is covered by an `allow` entry. */
function isAllowed(joined, allow) {
  return (allow ?? []).some((entry) => {
    const needle = entry.endsWith("/")
      ? entry
      : entry.replace(/\.[cm]?[jt]sx?$/, "");
    return (
      joined.includes(EXT_ROOT + needle) || joined.includes("/" + needle + ".")
    );
  });
}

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
                'Path fragments (extension-relative, e.g. "subagent/api") allowed to cross the boundary.',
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
      const filename = context.filename ?? context.getFilename();
      const owner = ownerOf(filename);
      if (owner === null || isTestFile(filename)) return {};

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
          !isAllowed(joined, options.allow)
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
