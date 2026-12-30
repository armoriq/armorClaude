import { isPlainObject, isSubsetValue, normalizeToolName } from "./common.mjs";

export function planFromCall(payload) {
  const goal = typeof payload.prompt === "string" ? payload.prompt : "ArmorClaude intent";
  const plan = { steps: [], metadata: { goal, source: "claude-code" } };
  if (typeof payload.toolName === "string" && payload.toolName.trim()) {
    plan.steps.push({
      action: payload.toolName.trim(),
      mcp: payload.mcpName || "claude-code",
      arguments: isPlainObject(payload.toolInput) ? payload.toolInput : {},
    });
  }
  return plan;
}

export function planCheckDenial(planCheck, toolName) {
  const tool = normalizeToolName(toolName);
  const named = (entry) => normalizeToolName(String(entry).split(":")[0]) === tool;
  if (!(planCheck?.deniedTools ?? []).some(named)) return null;
  const reason = (planCheck.deniedReasons ?? []).find(named);
  return `ArmorIQ plan check denied ${toolName}${reason ? ` (${reason})` : ""}`;
}

function getStepInputCandidates(step) {
  const candidates = [];
  if (isPlainObject(step.params)) {
    candidates.push(step.params);
  }
  if (isPlainObject(step.arguments)) {
    candidates.push(step.arguments);
  }
  return candidates;
}

export function findPlanStepIndices(plan, toolName, toolParams) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const normalizedTool = normalizeToolName(toolName);
  const matches = [];
  const paramMatches = [];
  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    if (!isPlainObject(step)) {
      continue;
    }
    const action =
      typeof step.action === "string"
        ? step.action
        : typeof step.tool === "string"
          ? step.tool
          : "";
    if (normalizeToolName(action) !== normalizedTool) {
      continue;
    }
    matches.push(idx);
    if (toolParams) {
      const inputCandidates = getStepInputCandidates(step);
      if (inputCandidates.some((inputs) => isSubsetValue(inputs, toolParams))) {
        paramMatches.push(idx);
      }
    }
  }
  return { matches, paramMatches };
}
