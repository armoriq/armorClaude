import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { savePolicyState } from "../scripts/lib/policy.mjs";
import {
  csrgReanchor,
  csrgToken,
  startBackend,
  startHookSession,
  waitFor,
} from "./helpers/hook-session.mjs";

const policyServer = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "policy-mcp.mjs"
);

async function trustSession(t, routes = {}) {
  const backend = await startBackend({
    "POST /v1/tokens": () => csrgToken(randomUUID()),
    ...routes,
  });
  const session = await startHookSession(t, backend);
  const client = new Client({ name: "trust-tools-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [policyServer],
      env: { ...session.env, CLAUDE_CODE_SESSION_ID: session.sessionId },
      stderr: "ignore",
    })
  );
  t.after(() => client.close());
  const record = () =>
    JSON.parse(readFileSync(path.join(session.dataDir, "runtime.json"), "utf8")).sessions[
      session.sessionId
    ];
  const callTool = async (name, args) =>
    (await client.callTool({ name, arguments: args })).content.map((c) => c.text).join("");
  return { ...session, requests: backend.requests, record, callTool };
}

const bash = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };

const LS_PLAN = { goal: "list", steps: [{ action: "Bash", arguments: { command: "ls" } }] };
const NEW_PLAN = { goal: "edit", steps: [{ action: "Edit", arguments: { file_path: "/a" } }] };

const forbid = (tool) => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "one-rule", description: "" },
  defaults: { decision: "allow", conflictResolution: "deny_overrides" },
  statements: [
    {
      id: "one-rule",
      effect: "forbid",
      principal: { type: "agent", id: "claude-code" },
      action: { type: "tool", eq: tool },
      resource: { type: "workspace", scope: "current" },
      conditions: [],
    },
  ],
});

async function replannedSession(t) {
  const s = await trustSession(t, { "POST /v1/trust/reanchor": () => [503, {}] });
  await savePolicyState(path.join(s.dataDir, "policy.json"), {
    version: 1,
    policy: forbid("NotebookEdit"),
  });
  await s.callTool("register_intent_plan", LS_PLAN);
  await s.hook(bash);
  await s.tokenReady();
  await s.callTool("register_intent_plan", NEW_PLAN);
  const decide = async (tool_name) =>
    (await s.hook({ hook_event_name: "PreToolUse", tool_name, tool_input: {} }))?.hookSpecificOutput
      ?.permissionDecision ?? "runs";
  const sent = (route) => s.requests.filter((r) => r.route === route).length;
  return { ...s, decide, sent };
}

for (const [blockedBy, tool] of [
  ["the plan", "Write"],
  ["a policy", "NotebookEdit"],
]) {
  // regression: #571
  test(`a new plan is used at once and the old one is gone, also when ${blockedBy} blocks the first call`, async (t) => {
    const s = await replannedSession(t);
    assert.equal(await s.decide(tool), "deny");
    assert.equal(s.record().keeper.state.plan.steps[0].tool, "Edit");
    assert.deepEqual([await s.decide("Edit"), await s.decide("Bash")], ["runs", "deny"]);
  });
}

// regression: #571
test("a policy change between a registration and the next call gets a new token", async (t) => {
  const s = await replannedSession(t);
  await savePolicyState(path.join(s.dataDir, "policy.json"), {
    version: 2,
    policy: forbid("Glob"),
  });
  await s.decide("Edit");
  await waitFor(() => s.sent("POST /v1/tokens") === 2, 15_000, "the new mint");
  assert.equal(s.sent("POST /v1/trust/reanchor"), 0);
});

// regression: #631
test("a registered plan stays revoked after the policy changes", async (t) => {
  const s = await trustSession(t, {
    "POST /v1/trust/revoke": () => [200, { trustId: randomUUID(), delta: "d" }],
  });
  await s.callTool("register_intent_plan", {
    goal: "list the directory",
    steps: [{ action: "Bash", arguments: { command: "ls" } }],
  });
  await s.hook(bash);
  await s.tokenReady();
  assert.match(await s.callTool("trust_revoke", { reason: "stop" }), /Token revoked/);
  await savePolicyState(path.join(s.dataDir, "policy.json"), {
    version: 2,
    policy: forbid("Glob"),
  });

  const after = await s.hook(bash);
  assert.equal(after?.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(s.record().keeper.state.kind, "revoked");
});

// regression: #631
test("after trust_revoke the next tool call mints no new token for the revoked plan", async (t) => {
  const s = await trustSession(t, {
    "POST /v1/trust/revoke": () => [200, { trustId: randomUUID(), delta: "d" }],
  });
  await s.hook(bash);
  await s.tokenReady();
  assert.match(await s.callTool("trust_revoke", { reason: "stop" }), /Token revoked/);
  assert.equal(s.record().keeper.state.kind, "revoked");

  const after = await s.hook(bash);
  assert.equal(s.record().keeper.state.kind, "revoked", "no pending mint for the revoked plan");
  assert.equal(after?.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(s.record().intentTokenRaw, "", "the revoked token no longer allows calls");

  assert.match(
    await s.callTool("register_intent_plan", {
      goal: "print the directory",
      steps: [{ action: "Bash", arguments: { command: "pwd" } }],
    }),
    /Intent registered/
  );
  await s.hook({ ...bash, tool_input: { command: "pwd" } });
  await s.tokenReady();
  assert.deepEqual(
    [s.record().keeper.state.kind, s.record().keeper.state.plan.steps[0].arguments.command.lit],
    ["active", "pwd"],
    "a new plan mints again"
  );
});

// regression: #571
test("a registration that leaves arguments out is answered with how to fix it and registers nothing", async (t) => {
  const s = await trustSession(t);
  const steps = [{ action: "Bash" }];
  assert.match(
    await s.callTool("register_intent_plan", { goal: "list", steps }),
    /nothing was registered\.\nStep 1 \(Bash\) states no arguments/
  );
});

const trustAnswer = (body) =>
  body.newPlan ? csrgReanchor(body) : [200, { trustId: randomUUID(), delta: "d" }];

for (const [tool, args, route, checkBody, keeperAfter] of [
  [
    "trust_revoke",
    { reason: "stop", cascade: true },
    "POST /v1/trust/revoke",
    (body) => assert.deepEqual([body.reason, body.cascade], ["stop", true]),
    (keeper) => assert.equal(keeper.state.kind, "revoked"),
  ],
  [
    "trust_reanchor",
    { updatedPlan: NEW_PLAN, reason: "scope grew" },
    "POST /v1/trust/reanchor",
    (body) => assert.deepEqual([body.reason, body.newPlan.steps[0].tool], ["scope grew", "Edit"]),
    (keeper) =>
      assert.deepEqual(
        [keeper.state.kind, keeper.state.plan.steps[0].tool, keeper.state.token.plan.steps[0].tool],
        ["active", "Edit", "Edit"]
      ),
  ],
  [
    "trust_delegate",
    { subtreePath: "/steps/[0]", delegateAgentId: "child-agent" },
    "POST /v1/trust/delegate",
    (body) =>
      assert.deepEqual([body.subtreePath, body.delegateAgentId], ["/steps/[0]", "child-agent"]),
    (keeper) => assert.equal(keeper.state.kind, "active"),
  ],
]) {
  // regression: #632
  test(`${tool} sends the session's signed token and plan id, and leaves the keeper as it should`, async (t) => {
    const s = await trustSession(t, { [route]: trustAnswer });
    await s.hook(bash);
    await s.tokenReady();
    const token = JSON.parse(s.record().intentTokenRaw);

    assert.doesNotMatch(await s.callTool(tool, args), /failed/);
    const bodies = s.requests.filter((r) => r.route === route).map((r) => r.body);
    assert.equal(bodies.length, 1);
    assert.deepEqual([bodies[0].token, bodies[0].planId], [token.jwtToken, token.planId]);
    checkBody(bodies[0]);
    keeperAfter(s.record().keeper);
  });
}
