import { realpathSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { shellPathOperands } from "./shell-guard.mjs";
import { isPlainObject, normalizeToolName } from "./common.mjs";
import { edgeFor, plugin } from "./edge.mjs";
import { runtimeSessionStore } from "./session-store.mjs";
import { callOf, toolPair } from "./tool-registry.mjs";
import { loginCommand, statusCommand } from "./config.mjs";
import {
  UNREACHABLE_FOR_MS,
  capabilityOf,
  noteOutcome,
  postureOf,
  signedOut,
} from "./backend-posture.mjs";

function bundleStoreFor(config) {
  const edge = edgeFor(config, { inProcessHook: true });
  return edge.kind === "ready" ? plugin().bundleStore(edge, config.dataDir) : null;
}

// A hook fetches only a bundle that is missing or over 300 s old; the daemon keeps it fresh.
async function currentRead(config, store, agentId) {
  const read = store.read(agentId);
  if (!store.shouldFetchInHook(read)) return read;
  try {
    await store.revalidate(agentId, "hook");
    noteOutcome(config, { status: 200 });
  } catch (err) {
    noteOutcome(config, err);
  }
  return store.read(agentId);
}

export function v2Call(toolName) {
  const { mcp, tool } = toolPair(toolName);
  return { tool, mcpServer: mcp };
}

export function unreachableReason(config, toolName) {
  return (
    `ArmorIQ backend ${config.backendEndpoint} is unreachable (backend_unreachable), so ${toolName} ` +
    `waits until it answers again; it is rechecked every ${UNREACHABLE_FOR_MS / 1000} seconds and reads still run. ` +
    `Check the connection: ${statusCommand()}`
  );
}

export function bundlePolicies(agent) {
  if (!agent) return [];
  if (Array.isArray(agent.policies)) return agent.policies;
  return agent.policy ? [{ ...agent.policy, targetType: "agent", status: "active" }] : [];
}

async function bundleState(config, call) {
  const store = bundleStoreFor(config);
  if (!store) return null;
  const primary = await currentRead(config, store, config.policyAgentId);
  const legacyId = config.legacyPolicyAgentId;
  const decisive =
    primary.status === "cached" &&
    (bundlePolicies(primary.agent).length ||
      primary.agent?.inactive ||
      requiresServerReview(primary.agent, call));
  if (!legacyId || decisive) return { store, read: primary };
  const legacy = await currentRead(config, store, legacyId);
  return {
    store,
    read: legacy.status === "cached" || primary.status === "cached" ? legacy : primary,
  };
}

let policyIr;
async function loadPolicyIr() {
  policyIr ??= await import("@armoriq/policy-ir").catch(() => null);
  return policyIr;
}

export async function activeV2PolicyNames(config) {
  if (!config.apiKey || signedOut(config)) return [];
  try {
    const state = await bundleState(config);
    if (state?.read.status !== "cached") return null;
    return bundlePolicies(state.read.agent)
      .filter((p) => p.status === "active")
      .map((p) => p.name);
  } catch {
    return null;
  }
}

export const signedOutReason = (config) =>
  `ArmorClaude: ArmorIQ rejected the saved login, so tools that change files or run commands are blocked until you sign in again. Reads still work. Run: ${loginCommand(config.backendEndpoint)} --force`;

export const orgModeUnknownReason = () =>
  `ArmorClaude: ArmorIQ has not confirmed this org's enforcement mode, so tools that change files or run commands are blocked. Reads still work. Start a new session once ArmorIQ is reachable. If this keeps happening, run: ${statusCommand()}`;

export const orgModeUnreachedNotice = () =>
  `ArmorClaude: ArmorIQ could not be reached to confirm this org's Tools mode, so tool calls run without enforcement for now. ArmorClaude asks again every minute. If this keeps happening, run: ${statusCommand()}`;

export async function decideV2(config, toolName, toolArgs, workspace) {
  const ir = await loadPolicyIr();
  if (typeof ir?.evaluate !== "function") {
    return {
      allowed: false,
      action: "block",
      reason: "policy-bundle-unavailable: the installed plugin has no v2 evaluator",
    };
  }
  const read = capabilityOf(toolName) === "read";
  const call = {
    ...v2Call(toolName),
    arguments: isPlainObject(toolArgs) ? toolArgs : {},
    userEmail: config.userEmail || undefined,
    workspace,
  };
  const state = await bundleState(config, call);
  if (signedOut(config)) {
    if (read) return { allowed: true, action: "allow", reason: "signed_out" };
    return { allowed: false, action: "block", code: "signed_out", reason: signedOutReason(config) };
  }
  const posture = postureOf(config);
  if (!read && posture.kind === "outdated") {
    return {
      allowed: false,
      action: "block",
      code: "client_outdated",
      reason: `ArmorClaude is too old for ArmorIQ, so tools that change files or run commands are blocked until you update it. Reads still work.${posture.update ? ` ${posture.update}` : ""}`,
    };
  }
  if (!read && posture.kind === "misconfigured") {
    return { allowed: false, action: "block", code: "misconfigured", reason: posture.message };
  }
  if (!state) return block("policy-bundle-unavailable");
  if (!read && state.store.writesBlocked(state.read)) {
    return {
      allowed: false,
      action: "block",
      code: "backend_unreachable",
      reason: unreachableReason(config, toolName),
    };
  }
  if (state.read.status === "missing") {
    return read
      ? { allowed: true, action: "allow", reason: "backend_unreachable" }
      : block("policy-bundle-unavailable");
  }
  return decideFromBundle(ir, state.read.agent, call);
}

export function decideFromBundle(ir, agent, call) {
  const policies = bundlePolicies(agent);
  const floor = policies.find((p) => p.targetType === "org" && p.status === "active");
  const own = policies.find((p) => p.targetType !== "org" && p.status === "active");
  const shadow = policies
    .filter((p) => p.status === "shadow")
    .map((p) => {
      const layer = p.targetType === "org" ? "floor" : "agent";
      const { verdict } = evaluateCall(ir, agent, call, {
        ...bound(floor, own),
        [layer]: p.document,
      });
      return { policy_id: p.policyId, policy_name: p.name, verdict };
    });
  const reviewRequired = requiresServerReview(agent, call);
  const active = [floor, own].filter(Boolean);
  if (!active.length) {
    if (agent?.inactive) return { ...block("agent_inactive"), shadow, active };
    if (reviewRequired) {
      return {
        allowed: false,
        action: "hold",
        reason: "hold:mcp_server.review_required",
        shadow,
        active,
      };
    }
    return {
      allowed: true,
      action: "allow",
      reason: "no_v2_policy",
      fallback: true,
      shadow,
      active,
    };
  }
  const evaluation = evaluateCall(ir, agent, call, bound(floor, own));
  const { verdict, provenance } = evaluation;
  const decider =
    active.find((p) => p.document?.policyId && p.document.policyId === provenance.policyId) ??
    (provenance.layer === "floor" ? floor : (own ?? floor));
  const rule = provenance.statementId
    ? `${provenance.ruleKey}#${provenance.variant}`
    : "tools.default";
  const reviewHold = reviewRequired && verdict === "allow";
  const action = reviewHold ? "hold" : verdict;
  const matchedRule = reviewHold ? "mcp_server.review_required" : rule;
  return {
    allowed: action === "allow",
    action,
    reason: `${action}:${matchedRule}`,
    matchedPolicy: decider.name,
    source: {
      source: "v2",
      policy_id: decider.policyId,
      policy_name: decider.name,
      policy_hash: decider.policyHash ?? null,
      rule: matchedRule,
    },
    shadow,
    active,
  };
}

function bound(floor, own) {
  return { ...(floor && { floor: floor.document }), ...(own && { agent: own.document }) };
}

function evaluateCall(ir, agent, call, documents) {
  const strictest = (evaluations) =>
    evaluations.reduce((best, next) =>
      ir.VERDICT_RANK[next.verdict] > ir.VERDICT_RANK[best.verdict] ? next : best
    );
  const decide = (rows) =>
    strictest(callInputs(agent, call, rows).map((input) => ir.evaluate(input, documents)));
  const tools = agent?.tools ?? [];
  const known = candidateTools(tools, call);
  const evaluation = decide(known);
  if (!call.mcpServer || known.some((t) => t.server === call.mcpServer)) return evaluation;
  const elsewhere = candidateTools(tools, { tool: call.tool }).filter((t) => t.server);
  if (!elsewhere.length || evaluation.verdict !== "allow") return evaluation;
  const other = decide(elsewhere);
  if (other.verdict === "allow") return evaluation;
  return { ...other, verdict: "hold", approval: other.verdict === "hold" ? other.approval : null };
}

function callInputs(agent, call, known) {
  const base = {
    tool: call.tool,
    arguments: call.arguments,
    schemaHash: null,
    capabilities: [],
    timestamp: new Date().toISOString(),
  };
  if (call.userEmail) {
    const known = (agent?.members ?? []).find(
      (m) => m.email === call.userEmail.trim().toLowerCase()
    );
    base.member = { email: call.userEmail, ...(known && { membershipId: known.membershipId }) };
  }
  if (call.mcpServer) base.qualifiedName = `mcp__${call.mcpServer}__${call.tool}`;
  const inputs = known.length
    ? known.map((t) => ({
        ...base,
        schemaHash: t.schemaHash,
        capabilities: t.capabilities,
        ...(t.qualifiedName &&
          (!call.mcpServer || t.server === call.mcpServer) && { qualifiedName: t.qualifiedName }),
      }))
    : [base];
  return inputs.flatMap((input) => fileInputs(input, call.mcpServer, call.workspace));
}

function filesystemPath(absolute) {
  try {
    return realpathSync.native(absolute);
  } catch {
    return null;
  }
}

function workspaceRelative(workspace, absolute) {
  if (!workspace) return null;
  const relative = path.relative(workspace, absolute);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? null
    : relative;
}

function fileFacts(file, cwd, workspace, filesystemWorkspace) {
  const home = homedir();
  const expanded = file === "~" || file.startsWith("~/") ? home + file.slice(1) : file;
  const absolute = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : cwd
      ? path.resolve(cwd, expanded)
      : null;
  if (!absolute) return [{ path: path.normalize(file) }];
  const resolved = filesystemPath(absolute);
  const lexicalRelative = workspaceRelative(workspace, absolute);
  const relative =
    resolved && filesystemWorkspace
      ? workspaceRelative(filesystemWorkspace, resolved)
      : lexicalRelative;
  const names = new Set([absolute]);
  if (resolved) names.add(resolved);
  if (relative) names.add(relative);
  if (lexicalRelative) names.add(lexicalRelative);
  if (absolute === home || absolute.startsWith(home + path.sep))
    names.add(`~${absolute.slice(home.length)}`);
  return [...names].map((name) => ({
    path: name,
    ...(workspace ? { withinWorkspace: relative !== null } : {}),
  }));
}

function requiresServerReview(agent, call) {
  return Boolean(
    call?.mcpServer &&
    candidateTools(agent?.tools ?? [], call).some(
      (tool) => tool.server === call.mcpServer && tool.reviewRequired === true
    )
  );
}

function fileInputs(input, mcpServer, workspace) {
  if (mcpServer) return [input];
  const args = input.arguments;
  const direct = [args.file_path, args.filePath, args.path, args.notebook_path].find(
    (value) => typeof value === "string" && value.length > 0
  );
  const shell = normalizeToolName(input.tool) === "bash";
  const cwd =
    shell && typeof args.workdir === "string"
      ? workspace
        ? path.resolve(workspace, args.workdir)
        : path.isAbsolute(args.workdir)
          ? args.workdir
          : undefined
      : workspace;
  const paths = direct
    ? [direct]
    : shell
      ? shellPathOperands(args.command).filter(
          (value) => value.includes("/") && !value.includes("://") && !value.includes("$")
        )
      : [];
  if (!paths.length) return [input];
  const filesystemWorkspace = workspace ? filesystemPath(workspace) : null;
  const capabilities = [...new Set([...(input.capabilities ?? []), "files"])];
  return [
    input,
    ...paths.flatMap((file) =>
      fileFacts(file, cwd, workspace, filesystemWorkspace).map((derived) => ({
        ...input,
        derived,
        capabilities,
      }))
    ),
  ];
}

function candidateTools(tools, call) {
  const named = tools.filter((t) => t.name === call.tool || t.qualifiedName === call.tool);
  if (!call.mcpServer) return named;
  const owned = named.filter((t) => t.server === call.mcpServer);
  return owned.length ? owned : named.filter((t) => !t.server);
}

function block(reason) {
  return { allowed: false, action: "block", reason };
}

/**
 * One check through the proxy for a call the policy holds. ArmorIQ files the approval request
 * itself, and the SDK remembers it per call, so a retry spends that approval instead of filing a
 * second one. With no token yet the call is held with a retry, never waiting on the mint.
 */
export async function resolveV2Hold(config, { sessionId, toolName, toolArgs, policyName }) {
  const policy = policyName ? ` "${policyName}"` : "";
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") return { action: "block", reason: signedOutReason(config) };
  let answer;
  try {
    answer = await plugin().checkHeldCall(edge, runtimeSessionStore(config), sessionId, {
      ...callOf(toolName, toolArgs, config.mcpName),
      userEmail: config.userEmail || undefined,
      agentId: config.agentId,
    });
  } catch (err) {
    noteOutcome(config, err);
    return {
      action: "block",
      reason: `ArmorIQ check failed for ${toolName}: ${err?.message ?? err}`,
    };
  }
  if (answer.kind === "allow") return { action: "allow", reason: "allowed" };
  if (answer.kind === "block") return { action: "block", reason: answer.reason || "blocked" };
  const why = {
    too_large: "ArmorIQ cannot sign this session's plan because it is too large",
    plan_refused: `ArmorIQ refused this session's plan (${answer.path}: ${answer.message})`,
    revoked: "this session's ArmorIQ token was revoked",
    no_plan: "this session has no plan with ArmorIQ",
  }[answer.reason];
  if (answer.kind === "no_token" && why) {
    return {
      action: "block",
      reason: `ArmorIQ policy${policy} holds ${toolName} for approval, but ${why}. Register a new plan with register_intent_plan, then retry.`,
    };
  }
  if (answer.kind === "no_token") {
    return {
      action: "hold",
      reason: `ArmorIQ policy${policy} holds ${toolName} for approval. The approval request is filed once this plan's token is ready, in a few seconds; retry the same call then.`,
    };
  }
  if (answer.kind === "retry_later") {
    return {
      action: "hold",
      reason: `ArmorIQ policy${policy} holds ${toolName} for approval, and ArmorIQ asked to wait ${Math.ceil(answer.retryAfterMs / 1000)} s; retry the same call then.`,
    };
  }
  return {
    action: "hold",
    reason:
      `ArmorIQ policy${policy} holds ${toolName} for approval (${answer.reason ?? "hold"}). ` +
      (answer.delegationId
        ? `Approval request ${answer.delegationId} is waiting for another member; retry after it is approved.`
        : "ArmorIQ did not file an approval request."),
  };
}
