/** Injection-safe rendering of subagent tasks and gate prompts. */

import {
  truncateForThreading,
  untrustedDataFresh,
} from "../_shared/threading.js";
import {
  joinNodeValue,
  ownValue,
  prunedHas,
  safeString,
  type NodeValue,
} from "./runner-utils.js";

export interface FencedParams {
  args: Record<string, string>;
  inputs: Record<string, NodeValue>;
  /**
   * Node ids pruned this run (unchosen switch branches). A ref naming a
   * pruned node renders as an EMPTY string (OPTION B: a green-validated doc
   * is runnable on every branch); a ref naming nothing in the doc is still
   * an unknown-ref error (typos are not swallowed).
   */
  pruned?: string[] | Set<string>;
  mapMode: boolean;
  item?: string;
  index?: number;
  count?: number;
}

/**
 * Render a subagent task template, wrapping EVERY upstream value (node
 * outputs and the map `item`) in a nonce-tagged untrusted-data fence and
 * byte-bounding it with truncateForThreading. Every wrapping operation gets
 * a fresh nonce. `args.*` refs are trusted
 * user input and substituted raw; `{{index}}`/`{{count}}` are numeric. A
 * ref naming a pruned node (unchosen switch branch) renders as an empty
 * string. Returns the rendered text or a validation error (unknown ref).
 */
export function renderFencedTask(
  template: string,
  p: FencedParams,
): { ok: true; text: string } | { ok: false; error: string } {
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  // Pruned node ids as a Set for O(1) lookup (accepts array or Set; the
  // runner passes its live Set — topological order guarantees every
  // predecessor, ran or pruned, is settled before this render, so it is
  // complete here).
  const pruned = p.pruned;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    out += template.slice(last, m.index);
    const ref = m[1];
    let substituted: string;
    if (ref === "item" || ref === "index" || ref === "count") {
      if (!p.mapMode)
        return {
          ok: false,
          error: `{{${ref}}} is only available on map-fanned nodes`,
        };
      if (ref === "item")
        substituted = untrustedDataFresh(
          "item",
          truncateForThreading(p.item ?? ""),
        );
      else
        substituted = String(ref === "index" ? (p.index ?? 0) : (p.count ?? 0));
    } else if (ref.startsWith("args.")) {
      const aname = ref.slice("args.".length);
      if (!Object.prototype.hasOwnProperty.call(p.args, aname))
        return { ok: false, error: `unknown argument {{args.${aname}}}` };
      substituted = safeString(ownValue(p.args, aname));
    } else {
      if (!Object.prototype.hasOwnProperty.call(p.inputs, ref)) {
        // A ref naming a node pruned by an upstream switch renders as an
        // empty string (the node exists in the doc but has no output this
        // run); a ref naming nothing at all still errors.
        if (prunedHas(pruned, ref)) {
          substituted = "";
        } else {
          return { ok: false, error: `unknown input reference {{${ref}}}` };
        }
      } else {
        const v = ownValue(p.inputs, ref) as NodeValue;
        substituted = untrustedDataFresh(
          ref,
          truncateForThreading(joinNodeValue(v)),
        );
      }
    }
    out += substituted;
    last = m.index + m[0].length;
  }
  out += template.slice(last);
  return { ok: true, text: out };
}
