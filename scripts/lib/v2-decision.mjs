import { realpathSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { shellPathOperands } from "./shell-guard.mjs";
import { buildAuthHeaders, isPlainObject, normalizeToolName, sha256Hex } from "./common.mjs";
import { enforceCall } from "./backend-client.mjs";
import { getSdkClient } from "./intent.mjs";
import { sdkModule } from "./sdk.mjs";
import { parseToolIdentity } from "./tool-registry.mjs";
import { loginCommand, statusCommand } from "./config.mjs";
import { recordAuthenticationSuccess } from "./audit-wal.mjs";
import {
  BACKEND_TIMEOUT_MS,
  UNREACHABLE_FOR_MS,
  backendUnreachable,
  capabilityOf,
  noteBackendStatus,
  noteBackendUnreachable,
  signedOut,
} from "./backend-posture.mjs";

const caches = new Map();

function bundleCache(config, agentId) {
  const key = `${config.backendEndpoint} ${agentId} ${sha256Hex(config.apiKey).slice(0, 16)}`;
  if (!caches.has(key)) {
    const { PolicyBundleCache } = sdkModule("policy-bundle");
    if (typeof PolicyBundleCache !== "function") return null;
    caches.set(
      key,
      new PolicyBundleCache(() => ({
        httpClient: bundleHttpClient(config),
        backendEndpoint: config.backendEndpoint,
        apiKey: config.apiKey,
        agentId,
      }))
    );
  }
  return caches.get(key);
}

function bundleHttpClient(config) {
  return {
    async get(url, { params = {}, headers = {} } = {}) {
      const target = new URL(url);
      for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), BACKEND_TIMEOUT_MS);
      try {
        const res = await fetch(target, {
          headers: { ...buildAuthHeaders(config), ...headers },
          signal: controller.signal,
        }).catch((err) => {
          noteBackendUnreachable(config);
          throw err;
        });
        noteBackendStatus(config, res.status);
        if (res.ok || res.status === 304) await recordAuthenticationSuccess(config);
        const data = res.status === 200 ? await res.json() : undefined;
        return { status: res.status, data, headers: { etag: res.headers.get("etag") ?? "" } };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function v2Call(toolName) {
  const identity = parseToolIdentity(toolName);
  const mcp = identity.category === "external-mcp" || identity.category === "plugin-mcp";
  return mcp
    ? { tool: identity.toolName, mcpServer: identity.serverName }
    : { tool: toolName, mcpServer: undefined };
}

export function unreachableReason(config, toolName) {
  return (
    `ArmorIQ backend ${config.backendEndpoint} is unreachable (backend_unreachable), so ${toolName} ` +
    `waits until it answers again; it is rechecked every ${UNREACHABLE_FOR_MS / 1000} seconds and reads still run. ` +
    `Check the connection: ${statusCommand()}`
  );
}

async function revalidate(cache, config, read) {
  if (backendUnreachable(config)) return;
  const { BUNDLE_REVALIDATE_MS } = sdkModule("policy-bundle");
  if (read && cache.state().status === "current") {
    cache.refresh(BUNDLE_REVALIDATE_MS).catch(() => {});
  } else {
    await cache.refresh(read ? 0 : UNREACHABLE_FOR_MS);
  }
}

export function bundlePolicies(agent) {
  if (!agent) return [];
  if (Array.isArray(agent.policies)) return agent.policies;
  return agent.policy ? [{ ...agent.policy, targetType: "agent", status: "active" }] : [];
}

async function bundleState(config, read, call) {
  const primary = bundleCache(config, config.policyAgentId);
  if (!primary) return null;
  await revalidate(primary, config, read);
  const state = primary.state();
  const legacyId = config.legacyPolicyAgentId;
  const decisive =
    bundlePolicies(state.agent).length ||
    state.agent?.inactive ||
    requiresServerReview(state.agent, call);
  if (!legacyId || (state.status === "current" && decisive)) return state;
  const legacy = bundleCache(config, legacyId);
  await revalidate(legacy, config, read);
  const legacyState = legacy.state();
  return legacyState.status === "current" || state.status === "current" ? legacyState : state;
}

let policyIr;
async function loadPolicyIr() {
  policyIr ??= await import("@armoriq/policy-ir").catch(() => null);
  return policyIr;
}

export async function activeV2PolicyNames(config) {
  if (!config.apiKey || signedOut(config)) return [];
  try {
    const state = await bundleState(config, true);
    if (state?.status !== "current") return null;
    return bundlePolicies(state.agent)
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

export async function decideV2(config, toolName, toolArgs, workspace) {
  const ir = await loadPolicyIr();
  const { PolicyBundleCache } = sdkModule("policy-bundle");
  if (typeof PolicyBundleCache !== "function" || typeof ir?.evaluate !== "function") {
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
  const state = await bundleState(config, read, call);
  if (signedOut(config)) {
    if (read) return { allowed: true, action: "allow", reason: "signed_out" };
    return { allowed: false, action: "block", code: "signed_out", reason: signedOutReason(config) };
  }
  if (backendUnreachable(config)) {
    if (!read) {
      return {
        allowed: false,
        action: "block",
        code: "backend_unreachable",
        reason: unreachableReason(config, toolName),
      };
    }
    if (state.status !== "current") {
      return { allowed: true, action: "allow", reason: "backend_unreachable" };
    }
  }
  if (state.status === "unavailable") return block("policy-bundle-unavailable");
  if (state.status === "stale") return block("policy-bundle-stale");
  return decideFromBundle(ir, state.agent, call);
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

function signedToken(intentTokenRaw) {
  try {
    const token = JSON.parse(intentTokenRaw);
    return { jwt_token: token.jwtToken, plan_id: token.planId ?? token.rawToken?.plan_id };
  } catch {
    return null;
  }
}

export async function resolveV2Hold(
  config,
  { intentTokenRaw, toolName, toolArgs, session, policyName, audit }
) {
  const policy = policyName ? ` "${policyName}"` : "";
  const intentToken = intentTokenRaw ? signedToken(intentTokenRaw) : null;
  if (!intentToken?.plan_id) {
    return {
      action: "hold",
      reason: `ArmorIQ policy${policy} holds ${toolName} for approval, but this session has no intent plan to attach the request to. Call register_intent_plan, then retry.`,
    };
  }
  const { tool, mcpServer } = v2Call(toolName);
  const args = isPlainObject(toolArgs) ? toolArgs : {};
  const domain = mcpServer ?? config.mcpName;
  const res = await enforceCall(
    config,
    {
      tool,
      mcp: domain,
      arguments: args,
      intent_token: intentToken,
      agent_id: config.agentId,
      user_email: config.userEmail || undefined,
    },
    {
      "X-ArmorIQ-Action-Id": audit.decisionId,
      ...(audit.prompt_id ? { "X-ArmorIQ-Prompt-Id": audit.prompt_id } : {}),
    }
  );
  const verdict = isPlainObject(res.data) ? res.data : {};
  const auditId =
    typeof verdict.audit_id === "string" && verdict.audit_id ? verdict.audit_id : undefined;
  if (!res.ok) {
    return {
      action: "block",
      auditId,
      reason: `ArmorIQ enforce failed for ${toolName} (HTTP ${res.status})`,
    };
  }
  if (verdict.allowed === true) {
    if (verdict.reason === "approved_delegation")
      forgetDelegation(session, intentToken, domain, tool, args);
    return { action: "allow", reason: verdict.reason || "allowed" };
  }
  if (verdict.enforcementAction !== "hold") {
    return { action: "block", reason: verdict.message || verdict.reason || "blocked", auditId };
  }
  const filed = await fileDelegation(config, {
    session,
    intentToken,
    tool,
    domain,
    args,
    reason: verdict.reason,
  });
  return {
    action: "hold",
    auditId,
    reason:
      `ArmorIQ policy${policy} holds ${toolName} for approval (${verdict.reason}). ` +
      (filed.delegationId
        ? `Approval request ${filed.delegationId} is waiting for another member; retry after it is approved.`
        : `The approval request could not be filed: ${filed.error}.`),
  };
}

function callShape(intentToken, domain, tool, args) {
  return sha256Hex(JSON.stringify([intentToken.plan_id, domain, tool, args]));
}

function forgetDelegation(session, intentToken, domain, tool, args) {
  if (!isPlainObject(session.v2Delegations)) return;
  const rest = { ...session.v2Delegations };
  delete rest[callShape(intentToken, domain, tool, args)];
  session.v2Delegations = rest;
}

async function fileDelegation(config, { session, intentToken, tool, domain, args, reason }) {
  const shape = callShape(intentToken, domain, tool, args);
  const filed = isPlainObject(session.v2Delegations) ? session.v2Delegations : {};
  if (filed[shape]) return { delegationId: filed[shape] };
  if (!config.userEmail) return { error: "the signed-in profile has no email" };
  try {
    const client = getSdkClient(config);
    const role = await client.resolveUserRole(config.userEmail).catch(() => null);
    const result = await client.createDelegationRequest({
      tool,
      action: "execute",
      arguments: args,
      requesterEmail: config.userEmail,
      requesterRole: role?.role || "agent_user",
      requesterLimit: role?.limit ?? 0,
      domain,
      planId: intentToken.plan_id,
      reason,
    });
    session.v2Delegations = { ...filed, [shape]: result.delegationId };
    return { delegationId: result.delegationId };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
