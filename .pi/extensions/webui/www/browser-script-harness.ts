import { pathToFileURL } from "node:url";

/**
 * Evaluate a browser classic script with the same function scope as the old
 * test harness, while giving V8 a real file URL for coverage attribution.
 *
 * `new Function` keeps the scripts' top-level declarations isolated between
 * jsdom boots. A sourceURL comment is a JavaScript comment, so it does not
 * change that behavior; V8 uses it as the script name in coverage events.
 * This is V8/DevTools metadata, not an ECMAScript module or a production
 * browser-loading mechanism; it is intentionally confined to the test harness.
 */
export function evaluateBrowserScript(source: string, filename: string): void {
  const sourceURL = pathToFileURL(filename).href;
  new Function(`${source}\n//# sourceURL=${sourceURL}`)();
}
