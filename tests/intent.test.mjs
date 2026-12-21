import test from "node:test";
import { NO_V2_POLICY_BACKEND } from "./helpers/v2-bundle.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { checkIntentTokenPlan, getSdkClient, requestIntent } from "../scripts/lib/intent.mjs";

function buildConfig(tmpDir, overrides = {}) {
  return {
    mode: "enforce",
    dataDir: tmpDir,
    policyFile: path.join(tmpDir, "policy.json"),
    runtimeFile: path.join(tmpDir, "runtime.json"),
    backendEndpoint: NO_V2_POLICY_BACKEND,
    proxyEndpoint: NO_V2_POLICY_BACKEND,
    csrgEndpoint: "http://127.0.0.1:8000",
    apiKey: "ak_test_12345678",
    useSdkIntent: false,
    intentEndpoint: "",
    validitySeconds: 60,
    timeoutMs: 5000,
    maxRetries: 1,
    verifySsl: true,
    llmId: "claude-code",
    mcpName: "claude-code",
    userId: "test-user",
    agentId: "test-agent",
    contextId: "default",
    intentRequired: false,
    policyUpdateEnabled: true,
    policyUpdateAllowList: ["*"],
    contextHintsEnabled: true,
    auditEnabled: false,
    planningEnabled: false,
    planningApiKey: "",
    debug: false,
    sanitize: {
      maxChars: 2000,
      maxDepth: 4,
      maxKeys: 50,
      maxItems: 50,
    },
    ...overrides,
  };
}

test("checkIntentTokenPlan detects intent drift", () => {
  const token = {
    plan: { steps: [{ action: "Read" }, { action: "Write" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Bash",
    toolParams: {},
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /intent drift/i);
});

test("checkIntentTokenPlan allows tool in plan", () => {
  const token = {
    plan: { steps: [{ action: "Read" }, { action: "Write" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Read",
    toolParams: {},
  });
  assert.equal(result.matched, true);
  assert.equal(result.blockReason, undefined);
});

test("checkIntentTokenPlan detects expired token", () => {
  const token = {
    plan: { steps: [{ action: "Read" }] },
    expiresAt: Math.floor(Date.now() / 1000) - 100,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Read",
    toolParams: {},
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /expired/i);
});

test("checkIntentTokenPlan: parameter mismatch is advisory by default (Phase 3 hardening)", () => {
  const token = {
    plan: {
      steps: [{ action: "Write", arguments: { file_path: "allowed.txt" } }],
    },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Write",
    toolParams: { file_path: "forbidden.txt" },
  });
  assert.equal(result.matched, true);
  assert.equal(result.blockReason, undefined);
});

test("checkToolAgainstPlan with strict=true blocks param mismatch (opt-in)", async () => {
  const { checkToolAgainstPlan } = await import("../scripts/lib/intent.mjs");
  const plan = {
    steps: [{ action: "Bash", arguments: { command: "npm test" } }],
  };
  const lax = checkToolAgainstPlan({ plan, toolName: "Bash", toolInput: { command: "rm -rf /" } });
  assert.equal(lax.allowed, true, "default lax mode allows mismatched params");
  const strict = checkToolAgainstPlan({
    plan,
    toolName: "Bash",
    toolInput: { command: "rm -rf /" },
    strict: true,
  });
  assert.equal(strict.allowed, false, "strict=true blocks mismatched params");
  assert.match(strict.reason, /parameters not allowed/i);
});

test("checkToolAgainstPlan still blocks tool-name drift even when permissive", async () => {
  const { checkToolAgainstPlan } = await import("../scripts/lib/intent.mjs");
  const plan = { steps: [{ action: "Read" }] };
  const r = checkToolAgainstPlan({ plan, toolName: "Bash", toolInput: { command: "x" } });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /tool not in plan/i);
});

test("requestIntent compiles ArmorClaude IR to SDK/CSRG policy shape", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, {
    apiKey: "ak_test_policy_compile",
    userId: "sdk-policy-user",
  });
  const client = getSdkClient(config);
  const originalCapture = client.capturePlan;
  const originalIssue = client.getIntentToken;
  let capturedPolicy;
  client.capturePlan = (_llm, _prompt, plan, metadata) => ({ plan, metadata });
  client.getIntentToken = async (capture, policy, validitySeconds) => {
    capturedPolicy = policy;
    return {
      tokenId: "tok-policy",
      planHash: "hash-policy",
      issuedAt: Date.now() / 1000,
      expiresAt: Date.now() / 1000 + validitySeconds,
      policy,
      rawToken: { plan: capture.plan },
      stepProofs: [],
      totalSteps: capture.plan.steps.length,
    };
  };

  try {
    await requestIntent(config, {
      prompt: "list db tables",
      plan: { steps: [{ action: "Bash" }] },
      session_id: "sdk-policy",
      policy_hash: "policy-hash-1",
      policy: {
        schemaVersion: "armor.policy.v1",
        kind: "PolicyProfile",
        metadata: { name: "allow-bash", description: "" },
        defaults: { decision: "deny", conflictResolution: "deny_overrides" },
        statements: [
          {
            id: "allow-all-bash",
            effect: "permit",
            principal: { type: "agent", id: "claude-code" },
            action: { type: "tool", eq: "Bash" },
            resource: { type: "workspace", scope: "current" },
            conditions: [],
          },
        ],
      },
      validitySeconds: 60,
    });
  } finally {
    client.capturePlan = originalCapture;
    if (originalIssue) client.getIntentToken = originalIssue;
  }

  assert.deepEqual(capturedPolicy.allow, ["*"]);
  assert.deepEqual(capturedPolicy.deny, []);
  assert.deepEqual(capturedPolicy.allowed_tools, ["Bash"]);
  assert.equal(capturedPolicy.metadata.source, "armorclaude");
  assert.equal(capturedPolicy.metadata.policyHash, "policy-hash-1");
});
