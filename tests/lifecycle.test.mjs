import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  handleSessionStart,
  handleSessionEnd,
  handleStop,
  handlePostToolUse,
  handlePostToolUseFailure,
  handlePreToolUse,
} from "../scripts/lib/engine.mjs";
import {
  upsertSession,
  loadRuntimeState,
  saveRuntimeState,
} from "../scripts/lib/runtime-state.mjs";
import { savePolicyState } from "../scripts/lib/policy.mjs";
import { loginTag } from "../scripts/lib/audit-wal.mjs";

// A hook never sends audit itself: it appends to the login's queue, which the daemon drains.
const queuedRows = (config) =>
  readFileSync(
    path.join(
      config.dataDir,
      "audit",
      loginTag(config.backendEndpoint, config.apiKey),
      "current.jsonl"
    ),
    "utf8"
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

function buildConfig(tmpDir, overrides = {}) {
  return {
    mode: "enforce",
    dataDir: tmpDir,
    policyFile: path.join(tmpDir, "policy.json"),
    runtimeFile: path.join(tmpDir, "runtime.json"),
    backendEndpoint: "http://127.0.0.1:3000",
    csrgEndpoint: "http://127.0.0.1:8000",
    apiKey: "",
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
    intentRequired: true,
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

test("handleSessionStart creates session and returns context", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const output = await handleSessionStart(
    { hook_event_name: "SessionStart", session_id: "sess-1", source: "startup" },
    config
  );
  assert.ok(output?.hookSpecificOutput?.additionalContext);
  assert.match(output.hookSpecificOutput.additionalContext, /ArmorClaude active/i);

  // Verify session was persisted
  const stateRaw = await readFile(config.runtimeFile, "utf8");
  const state = JSON.parse(stateRaw);
  assert.ok(state.sessions["sess-1"]);
  assert.ok(state.sessions["sess-1"].startedAt);
});

test("handleSessionEnd removes session", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  // Create session first
  await handleSessionStart({ hook_event_name: "SessionStart", session_id: "sess-2" }, config);
  // End it
  await handleSessionEnd({ hook_event_name: "SessionEnd", session_id: "sess-2" }, config);

  const stateRaw = await readFile(config.runtimeFile, "utf8");
  const state = JSON.parse(stateRaw);
  assert.equal(state.sessions["sess-2"], undefined);
});

test("handleStop returns null", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  await handleSessionStart({ hook_event_name: "SessionStart", session_id: "sess-3" }, config);
  const output = await handleStop({ hook_event_name: "Stop", session_id: "sess-3" }, config);
  assert.equal(output, null);
});

test("handlePostToolUse returns null when audit disabled", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { auditEnabled: false });
  const output = await handlePostToolUse(
    {
      hook_event_name: "PostToolUse",
      session_id: "sess-4",
      tool_name: "Read",
      tool_input: { file_path: "test.txt" },
      tool_response: { content: "hello" },
    },
    config
  );
  assert.equal(output, null);
});

test("handlePostToolUse sends audit when enabled", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { auditEnabled: true, apiKey: "test-key" });
  await handleSessionStart({ hook_event_name: "SessionStart", session_id: "sess-5" }, config);
  // Seed an intent token so the audit DTO carries a non-empty `token`. The
  // PostToolUse handler skips audit when no token is captured (armorclaude#41
  // — empty token previously crashed conmap-auto's Prisma upsert).
  {
    const rs = await loadRuntimeState(config.runtimeFile);
    upsertSession(rs, "sess-5", {
      intentTokenRaw: "test.jwt.token",
      expiresAt: Date.now() / 1000 + 600,
    });
    await saveRuntimeState(config.runtimeFile, rs);
  }

  const output = await handlePostToolUse(
    {
      hook_event_name: "PostToolUse",
      session_id: "sess-5",
      tool_name: "Read",
      tool_input: { file_path: "test.txt" },
      tool_response: { content: "hello" },
    },
    config
  );
  assert.equal(output, null);
  const [row] = queuedRows(config);
  assert.equal(row.action, "Read");
  assert.equal(row.status, "success");
});

test("handlePostToolUse records a session-scoped audit in all-allow mode (no token)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  // No policy file written → loadPolicyState defaults to all-allow, and no
  // intent token is seeded on the session. Pre-#116 this returned null (silent
  // audit trail whenever enforcement is off); now it emits a session-scoped row.
  const config = buildConfig(tmp, {
    auditEnabled: true,
    apiKey: "test-key",
    userId: "u1",
    agentId: "a1",
    mcpName: "claude-code",
  });

  const output = await handlePostToolUse(
    {
      hook_event_name: "PostToolUse",
      session_id: "sess-aa",
      tool_name: "Read",
      tool_input: { file_path: "x.txt" },
      tool_response: { content: "hi" },
    },
    config
  );
  assert.equal(output, null);
  const [row] = queuedRows(config);
  assert.equal(row.action, "Read");
  assert.equal(row.status, "success");
  assert.equal(row.token, undefined, "all-allow row carries no token");
  assert.equal(row.session_id, "sess-aa");
  assert.equal(row.user_id, "u1");
  assert.equal(row.agent_id, "a1");
  assert.equal(row.step_index, -1);
});

test("handlePostToolUse still skips audit with no token when NOT all-allow (enforce)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { auditEnabled: true, apiKey: "test-key" });
  // Seed a non-all-allow policy: a deny statement disqualifies frictionless mode.
  await savePolicyState(config.policyFile, {
    version: 1,
    policy: {
      schemaVersion: "armor.policy.v1",
      defaults: { decision: "allow" },
      statements: [{ id: "deny-bash", effect: "forbid", action: { type: "tool", eq: "Bash" } }],
    },
  });

  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const output = await handlePostToolUse(
      {
        hook_event_name: "PostToolUse",
        session_id: "sess-enforce",
        tool_name: "Read",
        tool_input: { file_path: "x.txt" },
        tool_response: { content: "hi" },
      },
      config
    );
    assert.equal(output, null);
    assert.equal(called, false, "must not fabricate an audit row without a token in enforce mode");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handlePostToolUseFailure logs failed status", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { auditEnabled: true, apiKey: "test-key" });
  await handleSessionStart({ hook_event_name: "SessionStart", session_id: "sess-6" }, config);
  {
    const rs = await loadRuntimeState(config.runtimeFile);
    upsertSession(rs, "sess-6", {
      intentTokenRaw: "test.jwt.token",
      expiresAt: Date.now() / 1000 + 600,
    });
    await saveRuntimeState(config.runtimeFile, rs);
  }

  await handlePostToolUseFailure(
    {
      hook_event_name: "PostToolUseFailure",
      session_id: "sess-6",
      tool_name: "Bash",
      tool_input: { command: "exit 1" },
      error: "Command failed with exit code 1",
    },
    config
  );
  const [row] = queuedRows(config);
  assert.equal(row.status, "failed");
  assert.equal(row.error_message, "Command failed with exit code 1");
});

test("SessionEnd does NOT call client.revoke when autoRevokeOnEnd is false", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-trust-norevoke-"));
  const config = buildConfig(tmp, {
    autoRevokeOnEnd: false,
    useSdkIntent: true,
    apiKey: "ak_test_norevoke",
    userId: "test-user-norevoke",
    auditEnabled: false,
  });
  const priorState = await loadRuntimeState(config.runtimeFile);
  upsertSession(priorState, "sess-trust-5", {
    intentTokenRaw: JSON.stringify({ tokenId: "tok_no_revoke" }),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  await saveRuntimeState(config.runtimeFile, priorState);

  const calls = [];
  const intentMod = await import("../scripts/lib/intent.mjs");
  const client = intentMod.getSdkClient(config);
  const originalRevoke = client.revoke;
  client.revoke = async () => {
    calls.push({});
    return { trustId: "should-not-fire" };
  };

  try {
    await handleSessionEnd({ hook_event_name: "SessionEnd", session_id: "sess-trust-5" }, config);
  } finally {
    if (originalRevoke) client.revoke = originalRevoke;
    else delete client.revoke;
  }

  assert.equal(calls.length, 0, "flag off → revoke must not fire");
});

test("Phase 4 A2: Stop hook does NOT refresh when token is fresh", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-a2-fresh-"));
  const config = buildConfig(tmp, {
    useSdkIntent: true,
    apiKey: "ak_test_a2_fresh",
    userId: "test-user-a2-fresh",
    refreshThresholdSeconds: 30,
    validitySeconds: 600,
  });
  const expiresAt = Math.floor(Date.now() / 1000) + 600; // 10 min left
  const priorState = await loadRuntimeState(config.runtimeFile);
  upsertSession(priorState, "sess-a2-2", {
    intentTokenRaw: JSON.stringify({ tokenId: "tok_fresh" }),
    plan: { goal: "g", steps: [{ action: "Read" }] },
    expiresAt,
  });
  await saveRuntimeState(config.runtimeFile, priorState);

  const calls = [];
  const intentMod = await import("../scripts/lib/intent.mjs");
  const client = intentMod.getSdkClient(config);
  const originalIssue = client.getIntentToken;
  client.getIntentToken = async () => {
    calls.push({ kind: "getIntentToken" });
    return {};
  };
  try {
    await handleStop({ hook_event_name: "Stop", session_id: "sess-a2-2" }, config);
  } finally {
    if (originalIssue) client.getIntentToken = originalIssue;
    else delete client.getIntentToken;
  }
  assert.equal(calls.length, 0, "fresh token must not trigger a refresh");
});

test("ArmorClaude's own MCP tools are never drift-blocked (deadlock prevention)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-deadlock-"));
  // Active plan that does NOT include register_intent_plan or any of the
  // plugin's own tools. Without the allowlist, the plugin would deadlock ---
  // the agent couldn't even call register_intent_plan to escape.
  // (autoReanchor removed; ignore the field — buildConfig falls back to defaults)
  const config = buildConfig(tmp, {});
  const priorState = await loadRuntimeState(config.runtimeFile);
  upsertSession(priorState, "sess-deadlock-1", {
    intentTokenRaw: JSON.stringify({ tokenId: "tok_x" }),
    plan: { goal: "narrow", steps: [{ action: "Read" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  await saveRuntimeState(config.runtimeFile, priorState);

  const pluginPrefixed = [
    "mcp__plugin_armorclaude_armorclaude-policy__register_intent_plan",
    "mcp__plugin_armorclaude_armorclaude-policy__policy_read",
    "mcp__plugin_armorclaude_armorclaude-policy__trust_revoke",
    "mcp__plugin_armorclaude_armorclaude-policy__trust_reanchor",
    "mcp__plugin_armorclaude_armorclaude-policy__trust_delegate",
  ];
  const directPrefixed = [
    "mcp__armorclaude-policy__register_intent_plan",
    "mcp__armorclaude-policy__trust_revoke",
  ];
  const baseTools = [
    "register_intent_plan",
    "policy_read",
    "trust_revoke",
    "trust_reanchor",
    "trust_delegate",
  ];

  for (const tool of [...pluginPrefixed, ...directPrefixed, ...baseTools]) {
    const out = await handlePreToolUse(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-deadlock-1",
        tool_name: tool,
        tool_input: { goal: "x", steps: [{ action: "Bash" }] },
      },
      config
    );
    // Allow path returns null (no deny output). A deny would set
    // hookSpecificOutput.permissionDecision = "deny".
    assert.equal(out, null, `${tool} should pass the allowlist (got: ${JSON.stringify(out)})`);
  }
});
