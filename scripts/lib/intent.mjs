import armoriqSdk from "@armoriq/sdk";
import { isPlainObject, isSubsetValue, normalizeToolName } from "./common.mjs";
import { compilePolicyForSdkIntent } from "./policy-compiler.mjs";

const { ArmorIQClient } = armoriqSdk;
const sdkClientCache = new Map();

function buildSdkClientKey(config) {
  return [
    config.apiKey,
    config.userId,
    config.agentId,
    config.contextId,
    config.backendEndpoint,
    config.csrgEndpoint,
  ].join("|");
}

export function getSdkClient(config) {
  const key = buildSdkClientKey(config);
  const cached = sdkClientCache.get(key);
  if (cached) {
    return cached;
  }
  const client = new ArmorIQClient({
    apiKey: config.apiKey,
    userId: config.userId,
    agentId: config.agentId,
    contextId: config.contextId,
    iapEndpoint: config.csrgEndpoint,
    backendEndpoint: config.backendEndpoint,
    timeout: config.timeoutMs,
    maxRetries: config.maxRetries,
    verifySsl: config.verifySsl,
    client: config.client,
  });
  sdkClientCache.set(key, client);
  return client;
}

function buildFallbackPlan(payload) {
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

function resolvePlan(payload) {
  if (isPlainObject(payload.plan)) {
    return payload.plan;
  }
  return buildFallbackPlan(payload);
}

export function extractPlanFromIntentToken(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  const rawToken = isPlainObject(parsed.rawToken) ? parsed.rawToken : undefined;
  const planCandidate =
    (rawToken && isPlainObject(rawToken.plan) ? rawToken.plan : undefined) ||
    (isPlainObject(parsed.plan) ? parsed.plan : undefined) ||
    (isPlainObject(parsed.token) && isPlainObject(parsed.token.plan)
      ? parsed.token.plan
      : undefined);
  if (!planCandidate) {
    return null;
  }
  const expiresAt = Number.isFinite(parsed.expiresAt)
    ? parsed.expiresAt
    : isPlainObject(parsed.token) && Number.isFinite(parsed.token.expires_at)
      ? parsed.token.expires_at
      : undefined;
  return { plan: planCandidate, expiresAt, planCheck: parsed.planCheck };
}

export function planCheckDenial(planCheck, toolName) {
  const tool = normalizeToolName(toolName);
  const named = (entry) => normalizeToolName(String(entry).split(":")[0]) === tool;
  if (!(planCheck?.deniedTools ?? []).some(named)) return null;
  const reason = (planCheck.deniedReasons ?? []).find(named);
  return `ArmorIQ plan check denied ${toolName}${reason ? ` (${reason})` : ""}`;
}

export function extractAllowedActions(plan) {
  const allowed = new Set();
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  for (const step of steps) {
    if (!isPlainObject(step)) {
      continue;
    }
    const action =
      typeof step.action === "string"
        ? step.action
        : typeof step.tool === "string"
          ? step.tool
          : "";
    if (action.trim()) {
      allowed.add(normalizeToolName(action));
    }
  }
  return allowed;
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

export function checkToolAgainstPlan({ plan, toolName, toolInput, strict = false }) {
  const normalizedTool = normalizeToolName(toolName);
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) {
    return { allowed: false, reason: "ArmorClaude intent plan is empty" };
  }
  const matches = [];
  for (const step of steps) {
    if (!isPlainObject(step)) {
      continue;
    }
    const action =
      typeof step.action === "string"
        ? step.action
        : typeof step.tool === "string"
          ? step.tool
          : "";
    if (normalizeToolName(action) === normalizedTool) {
      matches.push(step);
    }
  }
  if (!matches.length) {
    return { allowed: false, reason: `ArmorClaude intent drift: tool not in plan (${toolName})` };
  }
  if (!isPlainObject(toolInput)) {
    return { allowed: true };
  }
  let sawConstrainedMatch = false;
  for (const step of matches) {
    const inputCandidates = getStepInputCandidates(step);
    if (inputCandidates.length === 0) {
      return { allowed: true };
    }
    sawConstrainedMatch = true;
    if (inputCandidates.some((candidate) => isSubsetValue(candidate, toolInput))) {
      return { allowed: true };
    }
  }
  // Param checks are permissive by default; ARMORCLAUDE_STRICT_PARAM_CHECK=true turns on strict checking.
  if (sawConstrainedMatch && strict) {
    return {
      allowed: false,
      reason: `ArmorClaude intent mismatch: parameters not allowed for ${toolName}`,
    };
  }
  return { allowed: true };
}

export function checkIntentTokenPlan({ intentTokenRaw, toolName, toolParams }) {
  const parsed = extractPlanFromIntentToken(intentTokenRaw);
  if (!parsed) {
    return { matched: false };
  }
  if (parsed.expiresAt && Date.now() / 1000 > parsed.expiresAt) {
    return {
      matched: true,
      blockReason:
        "ArmorIQ intent token expired — call register_intent_plan to refresh, then retry",
      plan: parsed.plan,
    };
  }
  const denial = planCheckDenial(parsed.planCheck, toolName);
  if (denial) {
    return { matched: true, blockReason: denial, planCheckDenied: true, plan: parsed.plan };
  }
  const allowedActions = extractAllowedActions(parsed.plan);
  if (!allowedActions.has(normalizeToolName(toolName))) {
    return {
      matched: true,
      blockReason: `ArmorIQ intent drift: tool not in plan (${toolName})`,
      plan: parsed.plan,
    };
  }

  if (isPlainObject(toolParams)) {
    const paramCheck = checkToolAgainstPlan({
      plan: parsed.plan,
      toolName,
      toolInput: toolParams,
    });
    if (!paramCheck.allowed) {
      return {
        matched: true,
        blockReason: paramCheck.reason,
        plan: parsed.plan,
      };
    }
  }

  return {
    matched: true,
    params: isPlainObject(toolParams) ? toolParams : undefined,
    plan: parsed.plan,
  };
}

export async function requestIntent(config, payload) {
  if (!config.apiKey) {
    return { skipped: true };
  }
  const client = getSdkClient(config);
  const plan = resolvePlan({ ...payload, mcpName: config.mcpName });
  const metadata = {
    source: "claude-code",
    session_id: payload.session_id,
    policy_hash: payload.policy_hash,
    ...payload.metadata,
  };
  const capture = client.capturePlan(config.llmId, payload.prompt || "", plan, metadata);
  const sdkPolicy = payload.policy
    ? compilePolicyForSdkIntent(payload.policy, payload.policy_hash)
    : undefined;
  const token = await client.getIntentToken(capture, sdkPolicy, payload.validitySeconds, {
    contextId: payload.session_id,
  });
  const tokenRaw = JSON.stringify(token);
  const parsedFromToken = extractPlanFromIntentToken(tokenRaw);
  return {
    skipped: false,
    source: "armoriq-sdk",
    tokenRaw,
    plan: parsedFromToken?.plan || plan,
    expiresAt: Number.isFinite(token.expiresAt) ? token.expiresAt : parsedFromToken?.expiresAt,
  };
}
