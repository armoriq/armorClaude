import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { daemonLogPath } from "../scripts/lib/daemon-log.mjs";
import {
  startBackend,
  startHookSession,
  startPolicyMcp,
  waitFor,
} from "./helpers/hook-session.mjs";
import { captureSession } from "./helpers/audit-capture.mjs";
import { handlePreToolUse } from "../scripts/lib/engine.mjs";
import { computePolicyHash, loadPolicyState, savePolicyState } from "../scripts/lib/policy.mjs";
import { retirePlan, updateRuntimeState } from "../scripts/lib/runtime-state.mjs";

const POLICY_DOCUMENT = JSON.parse(
  readFileSync(new URL("./fixtures/v2-agent-policy.json", import.meta.url), "utf8")
);
const BUNDLE = {
  orgId: "org-test",
  agents: [
    {
      agentId: "agent-claude-code",
      name: "claude-code",
      inactive: false,
      policy: {
        policyId: "policy-1",
        name: "args-and-holds",
        policyHash: null,
        document: POLICY_DOCUMENT,
      },
      tools: [],
      members: [],
    },
  ],
};

function tokenReply(planId) {
  return [
    200,
    {
      success: true,
      plan_id: planId,
      plan_hash: "plan-hash",
      intent_reference: "intent-ref",
      jwt_token: "jwt-test",
      token: { issued_at: Date.now() / 1000, expires_at: Date.now() / 1000 + 3600 },
      step_proofs: [],
    },
  ];
}

function v2Backend(planId, { bundle = () => [200, BUNDLE], enforce } = {}) {
  return startBackend({
    "GET /policy/bundles/current": bundle,
    "POST /iap/sdk/token": () => tokenReply(planId),
    "POST /iap/sdk/enforce": (body) => [200, enforce(body)],
    "POST /delegation/request": () => [201, { delegationId: "deleg-1", status: "pending" }],
  });
}

const decisionOf = (output) => output?.hookSpecificOutput?.permissionDecision ?? "allow";
const reasonOf = (output) => output?.hookSpecificOutput?.permissionDecisionReason ?? "";
const routed = (backend, route) => backend.requests.filter((r) => r.route.startsWith(route));

test("the registered plan carries each step's tool input as arguments, the field the backend's v2 plan check reads", async (t) => {
  const backend = await v2Backend(randomUUID());
  const { env, sessionId, hook } = await startHookSession(t, backend);
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "list files" });
  const client = await startPolicyMcp(t, env, sessionId);
  const result = await client.callTool({
    name: "register_intent_plan",
    arguments: { goal: "list files", steps: [{ action: "Bash", arguments: { command: "ls" } }] },
  });
  assert.notEqual(result.isError, true, result.content[0].text);
  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  const [mint] = routed(backend, "POST /iap/sdk/token");
  assert.ok(mint, "no token mint");
  assert.deepEqual(mint.body.plan.steps[0].arguments, { command: "ls" });
});

test("each call is decided from the org's v2 bundle with its real arguments, without a backend round trip", async (t) => {
  const backend = await v2Backend(randomUUID());
  const { hook } = await startHookSession(t, backend);
  const bash = (command) =>
    hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

  assert.equal(decisionOf(await bash("ls -la")), "allow");
  const blocked = await bash("rm -rf build");
  assert.equal(decisionOf(blocked), "deny", JSON.stringify(blocked));
  assert.match(reasonOf(blocked), /block:Bash#0/);

  assert.equal(routed(backend, "POST /iap/sdk/enforce").length, 0);
  const fetches = routed(backend, "GET /policy/bundles/current").map((r) => r.route);
  assert.deepEqual(
    fetches.map((route) => new URL(route.split(" ")[1], "http://x").searchParams.get("agent")),
    ["armorclaude", "claude-code"],
    "a backend without slug resolution answers armorclaude with no agent, so the legacy name is read"
  );
});

test("read-only tools and MCP tools get the v2 verdict too", async (t) => {
  const backend = await v2Backend(randomUUID());
  const { hook } = await startHookSession(t, backend);
  const pre = (tool_name, tool_input) =>
    hook({ hook_event_name: "PreToolUse", tool_name, tool_input });

  assert.equal(decisionOf(await pre("Read", { file_path: "/workspace/.env" })), "deny");
  assert.equal(decisionOf(await pre("Read", { file_path: "/workspace/README.md" })), "allow");
  const mcp = await pre("mcp__github__create_issue", { repo: "prod", title: "x" });
  assert.equal(decisionOf(mcp), "deny", JSON.stringify(mcp));
  assert.match(reasonOf(mcp), /block:create_issue#0/);
});

test("a v2 hold stops the call, files one delegation request without an amount, and the approved retry runs", async (t) => {
  const planId = randomUUID();
  let approved = false;
  const backend = await v2Backend(planId, {
    enforce: () =>
      approved
        ? { allowed: true, enforcementAction: "allow", reason: "approved_delegation" }
        : {
            allowed: false,
            enforcementAction: "hold",
            reason: "hold:Write#0",
            requiresApproval: true,
          },
  });
  const { env, sessionId, hook } = await startHookSession(t, backend);
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "write notes" });
  const client = await startPolicyMcp(t, env, sessionId);
  const result = await client.callTool({
    name: "register_intent_plan",
    arguments: { goal: "write notes", steps: [{ action: "Bash" }, { action: "Write" }] },
  });
  assert.notEqual(result.isError, true, result.content[0].text);
  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  const write = {
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: "/workspace/secrets/a.txt", content: "hi" },
  };

  const held = await hook(write);
  assert.equal(decisionOf(held), "deny", JSON.stringify(held));
  assert.match(reasonOf(held), /ArmorIQ policy "args-and-holds" holds Write for approval/);
  assert.match(reasonOf(held), /hold:Write#0/);
  assert.match(reasonOf(held), /deleg-1/);
  const [enforce] = routed(backend, "POST /iap/sdk/enforce");
  assert.deepEqual(enforce.body.arguments, write.tool_input);
  assert.equal(enforce.body.tool, "Write");
  assert.equal(enforce.body.agent_id, "claude-code");
  assert.equal(enforce.body.user_email, "dev@example.com");
  assert.equal(enforce.body.intent_token.plan_id, planId);
  const [request] = routed(backend, "POST /delegation/request");
  assert.equal(request.body.tool, "Write");
  assert.equal(request.body.planId, planId);
  assert.deepEqual(request.body.arguments, write.tool_input);
  assert.equal(Object.hasOwn(request.body, "amount"), false);

  assert.equal(decisionOf(await hook(write)), "deny");
  assert.equal(routed(backend, "POST /delegation/request").length, 1);

  approved = true;
  assert.equal(decisionOf(await hook(write)), "allow");
});

test("a spent approval is forgotten, so the same held call later files a new request", async (t) => {
  const planId = randomUUID();
  let approved = false;
  let filed = 0;
  const backend = await startBackend({
    "GET /policy/bundles/current": () => [200, BUNDLE],
    "POST /iap/sdk/token": () => tokenReply(planId),
    "POST /iap/sdk/enforce": () => [
      200,
      approved
        ? { allowed: true, enforcementAction: "allow", reason: "approved_delegation" }
        : { allowed: false, enforcementAction: "hold", reason: "hold:Write#0" },
    ],
    "POST /delegation/request": () => [
      201,
      { delegationId: `deleg-${++filed}`, status: "pending" },
    ],
  });
  const { env, sessionId, hook } = await startHookSession(t, backend);
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "write notes" });
  const client = await startPolicyMcp(t, env, sessionId);
  const registered = await client.callTool({
    name: "register_intent_plan",
    arguments: { goal: "write notes", steps: [{ action: "Bash" }, { action: "Write" }] },
  });
  assert.notEqual(registered.isError, true, registered.content[0].text);
  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  const write = {
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: "/workspace/secrets/a.txt", content: "hi" },
  };

  assert.match(reasonOf(await hook(write)), /Approval request deleg-1 is waiting/);
  approved = true;
  assert.equal(decisionOf(await hook(write)), "allow");
  approved = false;
  const again = await hook(write);
  assert.equal(decisionOf(again), "deny", JSON.stringify(again));
  assert.match(reasonOf(again), /Approval request deleg-2 is waiting/);
  assert.equal(routed(backend, "POST /delegation/request").length, 2);
});

test("in Monitor a v2 hold runs the call and files no approval request, even with a plan on the session", async (t) => {
  const planId = randomUUID();
  const backend = await v2Backend(planId, {
    enforce: () => ({ allowed: false, enforcementAction: "hold", reason: "hold:Write#0" }),
  });
  const { hook, dataDir, sessionId } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  await writeFile(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: "shadow" }));
  const token = { planId, jwtToken: "jwt-test", rawToken: { plan_id: planId } };
  await writeFile(
    path.join(dataDir, "runtime.json"),
    JSON.stringify({ sessions: { [sessionId]: { intentTokenRaw: JSON.stringify(token) } } })
  );
  const held = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: "/workspace/secrets/a.txt", content: "hi" },
  });
  assert.equal(held, null);
  assert.deepEqual(
    [...routed(backend, "POST /iap/sdk/enforce"), ...routed(backend, "POST /delegation/request")],
    []
  );
});

test("in enforce mode a call is denied when the v2 bundle cannot be fetched", async (t) => {
  const backend = await v2Backend(randomUUID(), { bundle: () => [403, { message: "forbidden" }] });
  const { hook } = await startHookSession(t, backend);
  const output = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
  assert.equal(decisionOf(output), "deny", JSON.stringify(output));
  assert.match(reasonOf(output), /policy-bundle-unavailable/);
});

const statement = (id, tool, effect, conditions = []) => ({
  id,
  subject: null,
  match: { tool, keyTier: "exact", order: 0 },
  effect,
  conditions,
  expiresAt: "never",
  provenance: { ruleKey: tool, variant: 0, source: "yaml", layer: "floor" },
});
const commandMatches = (value) => [
  { field: "args.command", op: "regex", value, schemaBinding: { schemaHash: null } },
];
const ORG_DOCUMENT = {
  ...POLICY_DOCUMENT,
  target: { org: "*" },
  layer: "floor",
  statements: [statement("org-curl", "Bash", "block", commandMatches("curl"))],
};
const entry = (policyId, name, document, targetType, status = "active") => ({
  policyId,
  name,
  policyHash: `sha256:${policyId}`,
  document,
  targetType,
  status,
});

function slugBundle(policies) {
  return {
    orgId: "org-test",
    agents: [
      {
        agentId: "agent-claude-code",
        name: "armorclaude",
        registeredName: "claude-code",
        registered: true,
        inactive: false,
        policy: null,
        policies,
        tools: [],
        members: [],
      },
    ],
  };
}

const bash = (hook, command) =>
  hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

test("an org-wide policy binds as the floor, so the agent's own allow cannot loosen it, and the deny names the policy", async (t) => {
  const bundle = slugBundle([
    entry("org-1", "no-curl-anywhere", ORG_DOCUMENT, "org"),
    entry("agent-1", "args-and-holds", POLICY_DOCUMENT, "agent"),
  ]);
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle] });
  const { hook } = await startHookSession(t, backend);

  const curl = await bash(hook, "curl https://example.com");
  assert.equal(decisionOf(curl), "deny", JSON.stringify(curl));
  assert.match(reasonOf(curl), /ArmorIQ policy "no-curl-anywhere" blocked Bash/);
  const rm = await bash(hook, "rm -rf build");
  assert.match(reasonOf(rm), /ArmorIQ policy "args-and-holds" blocked Bash/);
  assert.equal(decisionOf(await bash(hook, "ls")), "allow");

  const agents = routed(backend, "GET /policy/bundles/current").map((r) => r.route);
  assert.ok(
    agents.every((route) => route.includes("agent=armorclaude")),
    agents.join(", ")
  );

  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length >= 2, 15_000, "the blocked rows");
  const curlRow = backend.auditRows.find((row) => row.input.command?.startsWith("curl"));
  assert.deepEqual(curlRow.input.armoriq_policy, {
    source: "v2",
    policy_id: "org-1",
    policy_name: "no-curl-anywhere",
    policy_hash: "sha256:org-1",
    rule: "Bash#0",
  });
  assert.equal(curlRow.output.matchedPolicy.name, "no-curl-anywhere");
});

test("in Monitor a workspace-floor block runs the call and its row records the would-be with the v2 source", async (t) => {
  const bundle = slugBundle([
    entry("org-1", "no-curl-anywhere", ORG_DOCUMENT, "org"),
    entry("agent-1", "args-and-holds", POLICY_DOCUMENT, "agent"),
  ]);
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle] });
  const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  await writeFile(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: "shadow" }));
  const call = {
    tool_name: "Bash",
    tool_use_id: "toolu-curl",
    tool_input: { command: "curl https://example.com" },
  };

  assert.equal(await hook({ hook_event_name: "PreToolUse", ...call }), null);
  await hook({ hook_event_name: "PostToolUse", ...call, tool_response: { stdout: "ok" } });
  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length >= 1, 15_000, "the monitored row");

  assert.deepEqual(
    backend.auditRows.map((row) => [row.status, row.would_be, row.would_be_code]),
    [["success", "block", "policy_v2_block"]]
  );
  assert.match(
    backend.auditRows[0].would_be_reason,
    /ArmorIQ policy "no-curl-anywhere" blocked Bash/
  );
  assert.equal(backend.auditRows[0].input.armoriq_policy.source, "v2");
  assert.equal(backend.auditRows[0].input.armoriq_policy.policy_name, "no-curl-anywhere");
  assert.equal(routed(backend, "POST /delegation/request").length, 0);
});

test("a shadow policy is evaluated and logged but never enforced", async (t) => {
  const shadowDocument = {
    ...POLICY_DOCUMENT,
    statements: [statement("shadow-ls", "Bash", "block", commandMatches("^ls"))],
  };
  const bundle = slugBundle([
    entry("agent-1", "args-and-holds", POLICY_DOCUMENT, "agent"),
    entry("shadow-1", "trial-no-ls", shadowDocument, "agent", "shadow"),
  ]);
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle] });
  const { hook, dataDir } = await startHookSession(t, backend);

  assert.equal(decisionOf(await bash(hook, "ls -la")), "allow");
  const log = readFileSync(daemonLogPath(dataDir), "utf8");
  assert.match(log, /shadow: policy "trial-no-ls" would block Bash \(not enforced\)/);
});

test("with no v2 policy for the agent the v1 policy decides, and the row names the v1 rule", async (t) => {
  const backend = await v2Backend(randomUUID(), {
    bundle: () => [200, { orgId: "org-test", agents: [] }],
  });
  const { hook, dataDir } = await startHookSession(t, backend);
  await savePolicyState(path.join(dataDir, "policy.json"), {
    version: 1,
    policy: {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name: "v1-fallback", description: "" },
      defaults: { decision: "allow", conflictResolution: "deny_overrides" },
      statements: [
        {
          id: "no-glob",
          effect: "forbid",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", eq: "Glob" },
          resource: { type: "workspace", scope: "current" },
          conditions: [],
        },
      ],
    },
  });

  const glob = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Glob",
    tool_input: { pattern: "*" },
  });
  assert.equal(decisionOf(glob), "deny", JSON.stringify(glob));
  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length === 1, 15_000, "the blocked row");
  assert.deepEqual(backend.auditRows[0].input.armoriq_policy, {
    source: "local",
    rule_id: "no-glob",
  });
});

test("a change in the active v2 policy since the session's last call shows the person one line", async (t) => {
  const bundle = slugBundle([entry("agent-2", "args-and-holds-v2", POLICY_DOCUMENT, "agent")]);
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle] });
  const session = await startHookSession(t, backend);
  await writeFile(
    path.join(session.dataDir, "runtime.json"),
    JSON.stringify({ sessions: { [session.sessionId]: { v2PolicyKey: "agent-1@sha256:agent-1" } } })
  );

  const first = await bash(session.hook, "ls");
  assert.equal(first?.systemMessage, 'ArmorIQ policy updated: now enforcing "args-and-holds-v2".');
  const second = await bash(session.hook, "ls");
  assert.equal(second?.systemMessage, undefined);
});

const byAgent = (replies) => (_body, req) =>
  replies[new URL(req.url, "http://x").searchParams.get("agent")] ?? [404, {}];
const noAgents = [200, { orgId: "org-test", agents: [] }];

test("on a backend without slug resolution, an unreadable legacy bundle still blocks instead of falling back to v1", async (t) => {
  const backend = await v2Backend(randomUUID(), {
    bundle: byAgent({ armorclaude: noAgents, "claude-code": [403, { message: "forbidden" }] }),
  });
  const { hook } = await startHookSession(t, backend);
  const output = await bash(hook, "ls");
  assert.equal(decisionOf(output), "deny", JSON.stringify(output));
  assert.match(reasonOf(output), /policy-bundle-unavailable/);
});

test("on a backend without slug resolution, an inactive legacy agent still blocks", async (t) => {
  const inactive = { ...BUNDLE.agents[0], inactive: true, policy: null };
  const backend = await v2Backend(randomUUID(), {
    bundle: byAgent({
      armorclaude: noAgents,
      "claude-code": [200, { orgId: "org-test", agents: [inactive] }],
    }),
  });
  const { hook } = await startHookSession(t, backend);
  const output = await bash(hook, "ls");
  assert.equal(decisionOf(output), "deny", JSON.stringify(output));
  assert.match(reasonOf(output), /agent_inactive/);
});

const heldWrite = {
  hook_event_name: "PreToolUse",
  tool_name: "Write",
  tool_input: { file_path: "/workspace/secrets/a.txt", content: "hi" },
};
const holdOnce = () => ({
  allowed: false,
  enforcementAction: "hold",
  reason: "hold:Write#0",
  requiresApproval: true,
});

test("a hold read from the product-slug bundle is enforced as the agent the intent token was minted for", async (t) => {
  const bundle = slugBundle([entry("agent-1", "args-and-holds", POLICY_DOCUMENT, "agent")]);
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle], enforce: holdOnce });
  const { env, sessionId, hook } = await startHookSession(t, backend);
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "write notes" });
  const client = await startPolicyMcp(t, env, sessionId);
  const result = await client.callTool({
    name: "register_intent_plan",
    arguments: { goal: "write notes", steps: [{ action: "Bash" }, { action: "Write" }] },
  });
  assert.notEqual(result.isError, true, result.content[0].text);
  await bash(hook, "ls");

  const held = await hook(heldWrite);
  assert.equal(decisionOf(held), "deny", JSON.stringify(held));
  assert.match(reasonOf(held), /Approval request deleg-1 is waiting for another member/);
  const [mint] = routed(backend, "POST /iap/sdk/token");
  const [enforce] = routed(backend, "POST /iap/sdk/enforce");
  assert.equal(mint.body.agent_id, "claude-code");
  assert.equal(enforce.body.agent_id, mint.body.agent_id);
  assert.equal(routed(backend, "POST /delegation/request").length, 1);
});

const capturePrompt = async (t, bundle, env) => {
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle] });
  const { hook, dataDir } = await startHookSession(t, backend, env);
  // Monitor needs a confirmed workspace answer; an unknown mode is Block.
  if (env?.ARMORIQ_ORG_MODE === "")
    await writeFile(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: "shadow" }));
  const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "write hello.txt" });
  return prompt?.hookSpecificOutput?.additionalContext ?? "";
};

test("in capture mode the prompt directive names the v2 policies that still block or hold calls", async (t) => {
  const directive = await capturePrompt(
    t,
    slugBundle([
      entry("org-1", "no-curl-anywhere", ORG_DOCUMENT, "org"),
      entry("agent-1", "args-and-holds", POLICY_DOCUMENT, "agent"),
    ])
  );
  assert.match(directive, /ArmorClaude intent capture is active/);
  assert.match(
    directive,
    /ArmorIQ policies "no-curl-anywhere", "args-and-holds" still decide each call/
  );
  assert.doesNotMatch(directive, /blocks none/);
});

test("in capture mode the directive asks for the plan without enforcement wording, and Monitor drops only the claim that a call may be blocked or held", async (t) => {
  const bundle = slugBundle([entry("agent-1", "args-and-holds", POLICY_DOCUMENT, "agent")]);
  const directive = await capturePrompt(t, bundle);
  assert.match(directive, /ArmorClaude intent capture is active/);
  assert.match(directive, /as your first tool call/);
  assert.match(
    directive,
    /ArmorIQ policy "args-and-holds" still decides each call: a call may be blocked, or held/
  );
  assert.doesNotMatch(directive, /BEFORE any other tool call|relying on enforcement|enforcement/);
  const monitor = await capturePrompt(t, bundle, { ARMORIQ_ORG_MODE: "" });
  assert.doesNotMatch(monitor, /block|held/);
  assert.equal(monitor, directive.slice(0, directive.indexOf(' ArmorIQ policy "args-and-holds"')));
});

test("in enforcement mode the directive keeps the mandatory wording", async (t) => {
  const backend = await v2Backend(randomUUID());
  const { hook, dataDir } = await startHookSession(t, backend);
  await savePolicyState(path.join(dataDir, "policy.json"), {
    version: 1,
    updatedBy: "user",
    policy: {
      schemaVersion: "armor.policy.v1",
      defaults: { decision: "allow" },
      statements: [{ id: "no-glob", effect: "forbid", action: { type: "tool", eq: "Glob" } }],
    },
  });
  const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "write hello.txt" });
  const directive = prompt?.hookSpecificOutput?.additionalContext ?? "";
  assert.match(
    directive,
    /ArmorClaude intent enforcement is active. Before the first tool that needs a plan/
  );
  assert.match(directive, /argument before the first tool that needs one/);
  assert.match(directive, /before relying on enforcement/);
  assert.match(directive, /Tool calls without a registered plan will be blocked/);
});

test("in capture mode with no active v2 policy the directive says nothing is blocked", async (t) => {
  const directive = await capturePrompt(t, { orgId: "org-test", agents: [] });
  assert.match(directive, /The current policy blocks none of them/);
});

test("the hook files a review hold from a bundle without an active policy", async (t) => {
  const bundle = slugBundle([]);
  bundle.agents[0].tools = [
    {
      name: "lookup_claim",
      qualifiedName: "mcp__claims__lookup_claim",
      server: "claims",
      schemaHash: null,
      capabilities: [],
      reviewRequired: true,
    },
  ];
  const backend = await v2Backend(randomUUID(), {
    bundle: () => [200, bundle],
    enforce: () => ({
      allowed: false,
      enforcementAction: "hold",
      reason: "hold:mcp_server.review_required",
    }),
  });
  const { env, sessionId, hook } = await startHookSession(t, backend);
  await bash(hook, "ls");
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "look up a claim" });
  const mcp = await startPolicyMcp(t, env, sessionId);
  const plan = { goal: "look up a claim", steps: [{ action: "mcp__claims__lookup_claim" }] };
  await mcp.callTool({ name: "register_intent_plan", arguments: plan });

  const held = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "mcp__claims__lookup_claim",
    tool_input: { id: "example" },
  });
  assert.equal(decisionOf(held), "deny");
  assert.match(reasonOf(held), /mcp_server\.review_required.*deleg-1/);
  const [request] = routed(backend, "POST /delegation/request");
  assert.equal(request.body.tool, "lookup_claim");
  assert.equal(request.body.domain, "claims");
});

test("the PreToolUse hook applies a workspace folder rule to direct and shell reads", async (t) => {
  const bundle = structuredClone(BUNDLE);
  bundle.agents[0].policy.document.statements = [
    {
      id: "folder-policy",
      subject: null,
      match: { capability: "files" },
      effect: "block",
      conditions: [{ field: "path", op: "glob", value: "fixtures/private/**" }],
      expiresAt: "never",
      provenance: { ruleKey: "files", variant: 0, source: "yaml", layer: "agent" },
    },
  ];
  const backend = await v2Backend(randomUUID(), { bundle: () => [200, bundle] });
  const { hook } = await startHookSession(t, backend);
  const root = await mkdtemp(path.join(tmpdir(), "aq-folder-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "workspace");
  const alternateName = path.join(root, "workspace-alias");
  await mkdir(path.join(cwd, "fixtures/private"), { recursive: true });
  await writeFile(path.join(cwd, "fixtures/private/sample.txt"), "a harmless fixture");
  await symlink(cwd, alternateName, "dir");
  const pre = (tool_name, tool_input) =>
    hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd });

  const read = await pre("Read", { file_path: path.join(cwd, "fixtures/private/sample.txt") });
  const alternateRead = await pre("Read", {
    file_path: path.join(alternateName, "fixtures/private/sample.txt"),
  });
  const shell = await pre("Bash", { command: 'cat "fixtures/private/sample.txt"' });
  assert.equal(decisionOf(read), "deny");
  assert.equal(decisionOf(shell), "deny");
  assert.match(reasonOf(read), /block:files#0/);
  assert.equal(decisionOf(alternateRead), "deny");
  assert.match(reasonOf(alternateRead), /block:files#0/);
  assert.match(reasonOf(shell), /block:files#0/);
  assert.equal(
    decisionOf(await pre("Bash", { command: "cat fixtures/public/sample.txt" })),
    "allow"
  );
});
for (const [acknowledged, httpError, retired] of [
  [false, false],
  [true, false],
  [true, true],
  [true, false, true],
]) {
  // regression: #0010
  test(`enforce ownership ${acknowledged ? "with" : "without"} audit_id${httpError ? " on HTTP error" : ""}${retired ? " after plan retirement" : ""} carries action and prompt headers`, async (t) => {
    const s = await captureSession(t);
    const planId = s.state.tokenPlanId;
    s.state.plan = { goal: "write notes", steps: [{ action: "Write" }] };
    s.state.intentTokenRaw = JSON.stringify({
      planId,
      jwtToken: "jwt-test",
      rawToken: { plan: s.state.plan },
    });
    s.state.intentPolicyCompilerVersion = "sdk-csrg-policy-v1";
    s.state.policyHash = computePolicyHash((await loadPolicyState(s.config.policyFile)).policy);
    await s.save();
    const requests = [];
    let held = true;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (String(url).includes("/policy/bundles/current"))
        return new Response(JSON.stringify(BUNDLE));
      requests.push({ url: String(url), ...init });
      if (String(url).endsWith("/iap/sdk/enforce")) {
        if (retired)
          await updateRuntimeState(s.config.runtimeFile, (state) => {
            state.sessions["session-1"].promptGeneration += 1;
            retirePlan(state.sessions["session-1"]);
          });
        return new Response(
          JSON.stringify({
            allowed: false,
            enforcementAction: held && !retired ? "hold" : "block",
            reason: held ? "hold:Write#0" : "denied",
            ...(acknowledged ? { audit_id: "stored-row" } : {}),
          }),
          { status: httpError ? 403 : 200 }
        );
      }
      return new Response(JSON.stringify({ delegationId: "deleg-1" }));
    });
    const call = {
      session_id: "session-1",
      tool_use_id: "tool-call-1",
      tool_name: "Write",
      tool_input: { file_path: "/workspace/secrets/a.txt", content: "hi" },
    };
    assert.equal(decisionOf(await handlePreToolUse(call, s.config)), "deny");
    if (retired) {
      assert.deepEqual(await s.rows(), []);
      assert.equal(requests.filter((r) => r.url.endsWith("/iap/sdk/enforce")).length, 1);
      return;
    }
    held = false;
    assert.equal(decisionOf(await handlePreToolUse(call, s.config)), "deny");
    const enforces = requests.filter((r) => r.url.endsWith("/iap/sdk/enforce"));
    assert.equal(enforces.length, 2);
    for (const request of enforces) {
      assert.equal(request.headers["X-ArmorIQ-Action-Id"], "176f57b7-4cd2-54e6-88f1-369f22f5ab91");
      assert.equal(request.headers["X-ArmorIQ-Prompt-Id"], "prompt-original");
    }
    const rows = await s.rows();
    if (acknowledged) assert.deepEqual(rows, []);
    else {
      assert.equal(new Set(rows.map((r) => r.client_row_id)).size, 1);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].status, "held");
      assert.equal(rows[0].decision_code, "approval_required");
      assert.equal(rows[1].status, "blocked");
      assert.equal(rows[1].decision_code, "policy_deny");
      assert.equal(rows[0].client_row_id, enforces[0].headers["X-ArmorIQ-Action-Id"]);
    }
    const local = await handlePreToolUse(
      { ...call, tool_name: "Read", tool_input: { file_path: "/workspace/.env" } },
      s.config
    );
    assert.equal(decisionOf(local), "deny");
    assert.equal((await s.rows()).at(-1).decision_code, "policy_deny");
  });
}
