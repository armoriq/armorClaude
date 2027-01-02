import { normalizeToolName } from "./common.mjs";
import { plugin } from "./edge.mjs";
import { toolPair } from "./tool-registry.mjs";

/** ArmorIQ's plan check names a planned tool without its MCP server. */
export function planCheckDenial(planCheck, toolName) {
  const tool = normalizeToolName(toolPair(toolName).tool);
  const named = (entry) => normalizeToolName(String(entry).split(":")[0]) === tool;
  if (!(planCheck?.deniedTools ?? []).some(named)) return null;
  const reason = (planCheck.deniedReasons ?? []).find(named);
  return `ArmorIQ plan check denied ${toolName}${reason ? ` (${reason})` : ""}`;
}

/** The plan's steps for this call's tool, and those of them whose arguments the call satisfies. */
export function findPlanStepIndices(plan, call) {
  const matches = [];
  const paramMatches = [];
  for (const [index, step] of plan.steps.entries()) {
    const { admitted, reason } = plugin().checkPlannedCall({ ...plan, steps: [step] }, call);
    if (reason === "tool_not_in_plan") continue;
    matches.push(index);
    if (admitted) paramMatches.push(index);
  }
  return { matches, paramMatches };
}

/** Which planned argument the call does not meet, by name and never by value; null when it passes. */
export function planFaultOf(plan, call) {
  const { reason, step, argument } = plugin().checkPlannedCall(plan, call);
  return argument === undefined
    ? null
    : { reason, step, argument: argument.slice(0, 128).toWellFormed() };
}
