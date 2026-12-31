// Shared plannotator tool allowlist policy for the top-level launcher and
// subagent children. Pi filters extension tool definitions against the
// initial --tools allowlist, so a later setActiveTools() call cannot recover
// a planner tool that was filtered out during session construction.

export const PLAN_MODE_TOOLS = Object.freeze([
  "plannotator_submit_plan",
  "plannotator_mark_done",
]);

export function includePlanModeTools(tools) {
  return [
    ...new Set([
      ...tools.filter((tool) => tool.length > 0),
      ...PLAN_MODE_TOOLS,
    ]),
  ];
}

export function hasPlannotatorExtension(args) {
  return args.some(
    (arg) =>
      typeof arg === "string" &&
      /(?:^|[/\\])plannotator(?:[/\\]|$)|@plannotator[/\\]pi-extension/.test(
        arg,
      ),
  );
}

/**
 * Merge the planner's phase tools into the effective --tools allowlist.
 * Pi accepts --tools/-t as separate argv values only, so every inline form is
 * normalized first. Pi gives an explicit tools list precedence over
 * --no-tools/-nt; when no list exists, --no-tools retains only the planner's
 * phase tools (idle strips them again). Arguments after -- are prompt text.
 */
export function withPlanModeToolsArgv(args) {
  // Normalize every inline occurrence, not only the effective last one: Pi
  // rejects an earlier unknown -t=value before it reaches the last flag.
  const next = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      next.push(...args.slice(i));
      break;
    }
    if (arg.startsWith("--tools=") || arg.startsWith("-t=")) {
      next.push("--tools", arg.slice(arg.indexOf("=") + 1));
    } else if (arg.startsWith("--exclude-tools=") || arg.startsWith("-xt=")) {
      next.push("--exclude-tools", arg.slice(arg.indexOf("=") + 1));
    } else {
      next.push(arg);
    }
  }

  let toolsTarget = -1;
  let noToolsTarget = -1;
  for (let i = 0; i < next.length; i++) {
    const arg = next[i];
    if (arg === "--") break;
    if (arg === "--no-tools" || arg === "-nt") {
      noToolsTarget = i;
      continue;
    }
    if (arg === "--tools" || arg === "-t") {
      if (i + 1 < next.length) {
        toolsTarget = i;
        i++; // Pi consumes the next argv element as the tool list.
      }
    }
  }

  if (toolsTarget >= 0) {
    const value = next[toolsTarget + 1];
    next[toolsTarget + 1] = includePlanModeTools(
      value.split(",").filter((tool) => tool.length > 0),
    ).join(",");
    return next;
  }
  if (noToolsTarget >= 0) {
    next.splice(noToolsTarget, 1, "--tools", PLAN_MODE_TOOLS.join(","));
  }
  return next;
}
