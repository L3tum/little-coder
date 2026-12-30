/**
 * Compatibility re-export for skill-inject's public frontmatter module.
 * The pure parser lives in _shared so skill-catalog can use the same parser
 * without importing upward into skill-inject.
 */
export * from "../_shared/skill-frontmatter.js";
