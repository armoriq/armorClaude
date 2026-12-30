import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handlePreToolUse, handleUserPromptSubmit } from "../scripts/lib/engine.mjs";
import { boundPlan } from "./helpers/hook-session.mjs";
import { evaluatePolicy, loadPolicyState, savePolicyState } from "../scripts/lib/policy.mjs";
import { readJson, writeJson } from "../scripts/lib/fs-store.mjs";

function buildConfig(tmpDir, overrides = {}) {
  return {
    mode: "enforce",
    dataDir: tmpDir,
    policyFile: path.join(tmpDir, "policy.json"),
    runtimeFile: path.join(tmpDir, "runtime.json"),
    backendEndpoint: "http://127.0.0.1:3000",
    csrgEndpoint: "http://127.0.0.1:8080",
    apiKey: "",
    useSdkIntent: false,
    intentEndpoint: "",
    validitySeconds: 60,
    timeoutMs: 8000,
    maxRetries: 1,
    verifySsl: true,
    llmId: "claude-code",
    mcpName: "claude-code",
    userId: "test-user",
    agentId: "test-agent",
    contextId: "default",
    intentRequired: false,
    auditEnabled: false,
    planningEnabled: false,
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

// An all-allow policy, also the default with no policy.json, disables the
// intent gate, so intent tests need at least one non-permit statement.
async function writeEnforcingPolicy(config) {
  await writeJson(config.policyFile, {
    version: 1,
    updatedAt: new Date().toISOString(),
    policy: {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name: "enforcing", description: "" },
      defaults: { decision: "allow", conflictResolution: "deny_overrides" },
      statements: [
        {
          id: "forbid-webfetch",
          effect: "forbid",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", in: ["WebFetch"] },
          resource: { type: "workspace", scope: "current" },
          conditions: [],
        },
      ],
    },
    history: [],
  });
}

test("evaluatePolicy denies matching deny rule", () => {
  const decision = evaluatePolicy({
    policy: {
      rules: [{ id: "policy1", action: "deny", tool: "web_fetch" }],
    },
    toolName: "web_fetch",
    toolParams: { url: "https://example.com" },
  });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /policy forbid/i);
});

test("savePolicyState persists canonical IR without legacy rules mirror", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const policyFile = path.join(tmp, "policy.json");
  await savePolicyState(policyFile, {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: "test",
    policy: {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name: "grouped", description: "" },
      defaults: { decision: "deny", conflictResolution: "deny_overrides" },
      statements: [
        {
          id: "allow-read-tools",
          effect: "permit",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", in: ["Read", "Grep", "Glob"] },
          resource: { type: "workspace", scope: "current" },
          conditions: [],
        },
      ],
    },
    history: [],
  });
  const raw = await readJson(policyFile, null);
  assert.equal(raw.policy.rules, undefined);
  assert.deepEqual(raw.policy.statements[0].action, { type: "tool", in: ["Read", "Grep", "Glob"] });
  const loaded = await loadPolicyState(policyFile);
  assert.equal(loaded.policy.rules, undefined);
  assert.deepEqual(loaded.policy.statements[0].action, {
    type: "tool",
    in: ["Read", "Grep", "Glob"],
  });
});

test("handleUserPromptSubmit no longer processes policy commands (removed for security)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const output = await handleUserPromptSubmit(
    {
      hook_event_name: "UserPromptSubmit",
      session_id: "session-1",
      prompt: "Policy new: block web_fetch for payment data",
    },
    config
  );
  assert.notEqual(
    output?.decision,
    "block",
    "Policy commands should no longer be blocked/processed by UserPromptSubmit"
  );
});

test("handlePreToolUse denies when policy blocks tool", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.policyFile,
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: "test",
      policy: { rules: [{ id: "policy1", action: "deny", tool: "write" }] },
      history: [],
    }),
    "utf8"
  );

  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "session-2",
      tool_name: "write",
      tool_input: { file_path: "a.txt" },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
});

// regression: armoriq/conmap-auto#3748
test("a local rule sees the part of a command after 2,100 characters", async () => {
  const config = buildConfig(await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-")));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.policyFile,
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: "test",
      policy: {
        schemaVersion: "armor.policy.v1",
        defaults: { decision: "allow" },
        statements: [
          {
            id: "no-ssh",
            effect: "forbid",
            principal: { type: "any" },
            action: { type: "tool", eq: "Bash" },
            resource: { type: "any" },
            conditions: [{ field: "file.path", op: "starts_with", value: "/home/u/.ssh/" }],
          },
        ],
      },
      history: [],
    }),
    "utf8"
  );
  const reason = async (command) => {
    const input = {
      hook_event_name: "PreToolUse",
      session_id: "session-long",
      tool_name: "Bash",
      tool_input: { command },
    };
    const output = await handlePreToolUse(input, config);
    return output?.hookSpecificOutput?.permissionDecisionReason ?? "";
  };
  assert.match(await reason(`echo ${"x".repeat(2100)}; cat /home/u/.ssh/id_rsa`), /no-ssh/);
  assert.doesNotMatch(await reason("cat /home/u/notes.txt"), /no-ssh/);
});

test("handlePreToolUse asks with Claude Code native UI when policy requires approval", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.policyFile,
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: "test",
      policy: { rules: [{ id: "hold-bash", action: "require_approval", tool: "Bash" }] },
      history: [],
    }),
    "utf8"
  );

  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "session-hold-bash",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "ask");
  assert.match(
    output?.hookSpecificOutput?.permissionDecisionReason || "",
    /requires approval: hold-bash/
  );
});

test("handlePreToolUse asks for held read-only tools instead of bypassing policy fast-path", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.policyFile,
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: "test",
      policy: { rules: [{ id: "hold-read", action: "require_approval", tool: "Read" }] },
      history: [],
    }),
    "utf8"
  );

  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "session-hold-read",
      tool_name: "Read",
      tool_input: { file_path: "README.md" },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "ask");
  assert.match(
    output?.hookSpecificOutput?.permissionDecisionReason || "",
    /requires approval: hold-read/
  );
});

test("handlePreToolUse asks through native UI for default hold unmatched tools", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.policyFile,
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: "test",
      policy: {
        schemaVersion: "armor.policy.v1",
        kind: "PolicyProfile",
        metadata: { name: "default-hold", description: "" },
        defaults: { decision: "hold", conflictResolution: "deny_overrides" },
        statements: [],
      },
      history: [],
    }),
    "utf8"
  );

  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "session-default-hold",
      tool_name: "Write",
      tool_input: { file_path: "a.txt", content: "hello" },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "ask");
  assert.match(output?.hookSpecificOutput?.permissionDecisionReason || "", /default hold/);
});

test("handlePreToolUse lets Claude coordination tools bypass user policy default deny", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.policyFile,
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: "test",
      policy: {
        schemaVersion: "armor.policy.v1",
        kind: "PolicyProfile",
        metadata: { name: "default-deny", description: "" },
        defaults: { decision: "deny", conflictResolution: "deny_overrides" },
        statements: [],
      },
      history: [],
    }),
    "utf8"
  );

  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "session-toolsearch-default-deny",
      tool_name: "ToolSearch",
      tool_input: { query: "anything" },
    },
    config
  );
  assert.equal(output, null);
});

test("handlePreToolUse blocks direct policy file writes before policy/intent checks", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: false });
  const targets = [{ tool_name: "Write", tool_input: { file_path: config.policyFile } }];
  for (const target of targets) {
    const output = await handlePreToolUse(
      {
        hook_event_name: "PreToolUse",
        session_id: "policy-write-guard",
        ...target,
      },
      config
    );
    assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(
      output?.hookSpecificOutput?.permissionDecisionReason || "",
      /direct modification/i
    );
  }
});

test("handlePreToolUse blocks Bash policy-management bypasses", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: false });
  const commands = [
    `echo '{}' > ${config.policyFile}`,
    "node -e \"import('./scripts/lib/armor-policy-commands.mjs').then(m => m.handleArmorPolicyCommand('/armor policy reset', {}))\"",
    "node -e \"import('./scripts/lib/policy.mjs').then(m => m.savePolicyState('policy.json', {}))\"",
  ];
  for (const command of commands) {
    const output = await handlePreToolUse(
      {
        hook_event_name: "PreToolUse",
        session_id: "policy-bash-guard",
        tool_name: "Bash",
        tool_input: { command },
      },
      config
    );
    assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
  }
});

test("handlePreToolUse denies IR Bash program forbids with env-prefixed command", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: false });
  await writeJson(config.policyFile, {
    version: 1,
    updatedAt: new Date().toISOString(),
    policy: {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name: "bash-deny", description: "" },
      defaults: { decision: "deny", conflictResolution: "deny_overrides" },
      statements: [
        {
          id: "allow-ls",
          effect: "permit",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", eq: "Bash" },
          resource: { type: "workspace", scope: "current" },
          conditions: [
            { field: "bash.program", op: "in", value: ["ls"] },
            { field: "bash.hasWriteRedirection", op: "eq", value: false },
          ],
        },
        {
          id: "deny-psql-gcloud",
          effect: "forbid",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", eq: "Bash" },
          resource: { type: "workspace", scope: "current" },
          conditions: [{ field: "bash.program", op: "in", value: ["psql", "gcloud"] }],
        },
      ],
    },
    history: [],
  });
  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "policy-bash-ir-deny",
      tool_name: "Bash",
      tool_input: {
        command: "PGPASSWORD='secret' psql -h 127.0.0.1 -U postgres -d app -c \"\\dt\"",
      },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output?.hookSpecificOutput?.permissionDecisionReason || "", /deny-psql-gcloud/);
});

test("handlePreToolUse drops a cached intent token when the policy hash changes", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: false });
  await writeJson(config.policyFile, {
    version: 2,
    updatedAt: new Date().toISOString(),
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
    history: [],
  });
  await writeJson(config.runtimeFile, {
    sessions: {
      stale: {
        intentTokenRaw: JSON.stringify({ tokenId: "old" }),
        plan: boundPlan("list", ["Bash"]),
        policyHash: "old-policy-hash",
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      },
    },
    mcpRegistry: {},
  });

  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "stale",
      tool_name: "Bash",
      tool_input: { command: "psql -c '\\dt'" },
    },
    config
  );
  assert.equal(output, null);
  const runtime = await readJson(config.runtimeFile, {});
  assert.equal(runtime.sessions.stale.intentTokenRaw, "");
  assert.notEqual(runtime.sessions.stale.policyHash, "old-policy-hash");
});

const OLD_PLAN = { steps: [{ action: "Bash", tool: "Bash", mcp: "claude-code", arguments: {} }] };
for (const [where, held] of [
  ["session", { plan: OLD_PLAN, intentTokenRaw: JSON.stringify({ jwtToken: "old" }) }],
  ["keeper's record", { keeper: { generation: 1, state: { kind: "active", plan: OLD_PLAN } } }],
]) {
  // regression: #571
  test(`a plan of the old shape in the ${where} is dropped with its token, and the agent registers again`, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
    const config = buildConfig(tmp, { intentRequired: true });
    await writeEnforcingPolicy(config);
    await writeJson(config.runtimeFile, { sessions: { old: held } });
    const bash = {
      hook_event_name: "PreToolUse",
      session_id: "old",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    };
    assert.match(JSON.stringify(await handlePreToolUse(bash, config)), /intent plan missing/);
    const plan = boundPlan("list", ["Bash", { command: { lit: "ls" } }]);
    await writeJson(path.join(tmp, "pending-plan.old.json"), { plan });
    assert.equal(await handlePreToolUse(bash, config), null);
    const { old } = (await readJson(config.runtimeFile, {})).sessions;
    assert.deepEqual([old.plan, !old.intentTokenRaw, old.keeper], [plan, true, undefined]);
  });
}

test("handlePreToolUse denies missing intent when strict", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: true });
  await writeEnforcingPolicy(config);
  // Read-only tools skip the intent check, so this needs a mutating tool.
  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "session-3",
      tool_name: "edit",
      tool_input: { file_path: "a.txt", old_string: "x", new_string: "y" },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output?.hookSpecificOutput?.permissionDecisionReason || "", /intent plan missing/i);
});

for (const [what, plan, said] of [
  ["with no plan", undefined, /plan missing for this session: Edit is not planned/],
  ["off the plan", boundPlan("the task", ["Read"]), /tool not in plan \(Edit\)/],
]) {
  // regression: #571
  test(`a call blocked ${what} is told what was not planned and the format, never its own arguments`, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-deny-"));
    const config = buildConfig(tmp, { intentRequired: true });
    await writeEnforcingPolicy(config);
    await writeJson(config.runtimeFile, { sessions: { "deny-1": { plan } } });
    const output = await handlePreToolUse(
      {
        hook_event_name: "PreToolUse",
        session_id: "deny-1",
        tool_name: "Edit",
        tool_input: { file_path: "blocked.txt", old_string: "a", new_string: "b" },
      },
      config
    );
    const reason = output?.hookSpecificOutput?.permissionDecisionReason || "";
    assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(reason, said);
    assert.match(reason, /register_intent_plan with a plan of the whole task/);
    assert.doesNotMatch(reason, /blocked\.txt/);
  });
}

test("handlePreToolUse fast-paths read-only tools without intent (Phase 4 A1)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: true });
  for (const tool of ["read", "grep", "glob", "websearch", "webfetch", "exitplanmode"]) {
    const output = await handlePreToolUse(
      {
        hook_event_name: "PreToolUse",
        session_id: "session-fastpath",
        tool_name: tool,
        tool_input: {},
      },
      config
    );
    assert.equal(
      output,
      null,
      `${tool} should be fast-pathed (no plan check); got ${JSON.stringify(output)}`
    );
  }
});

test("handlePreToolUse allows tool when local plan matches (no backend)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: true });
  // Seed a local plan as if register_intent_plan had been called
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.runtimeFile,
    JSON.stringify({
      sessions: {
        "local-1": {
          plan: boundPlan("read x", ["Read"]),
          updatedAt: Math.floor(Date.now() / 1000),
        },
      },
    }),
    "utf8"
  );
  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "local-1",
      tool_name: "Read",
      tool_input: { file_path: "x.txt" },
    },
    config
  );
  assert.equal(output, null);
});

test("handlePreToolUse denies drift when local plan exists (no backend)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: true });
  await writeEnforcingPolicy(config);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    config.runtimeFile,
    JSON.stringify({
      sessions: {
        "local-2": {
          plan: boundPlan("read x", ["Read"]),
          updatedAt: Math.floor(Date.now() / 1000),
        },
      },
    }),
    "utf8"
  );
  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "local-2",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    },
    config
  );
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(
    output?.hookSpecificOutput?.permissionDecisionReason || "",
    /intent drift|not in plan/i
  );
});

test("handlePreToolUse replaces stale local plan with fresh pending-plan.json", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { intentRequired: true });
  const { writeFile } = await import("node:fs/promises");
  // Seed an old "Read"-only plan in the session
  await writeFile(
    config.runtimeFile,
    JSON.stringify({
      sessions: {
        "multi-1": {
          plan: boundPlan("old read", ["Read"]),
          updatedAt: Math.floor(Date.now() / 1000),
        },
      },
    }),
    "utf8"
  );
  // Drop a NEW pending plan that allows Bash (simulates register_intent_plan)
  await writeFile(
    path.join(tmp, "pending-plan.json"),
    JSON.stringify({
      plan: boundPlan("list etc", ["Bash"]),
      registeredAt: Date.now(),
    }),
    "utf8"
  );
  const output = await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: "multi-1",
      tool_name: "Bash",
      tool_input: { command: "ls /etc" },
    },
    config
  );
  assert.equal(output, null, "Bash should be allowed under the freshly registered plan");
  const runtime = await readJson(config.runtimeFile, {});
  assert.equal(typeof runtime.sessions["multi-1"].policyHash, "string");
  assert.ok(runtime.sessions["multi-1"].policyHash.length > 20);
});

test("handleUserPromptSubmit no longer injects policy_update hints (removed for security)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { planningEnabled: true });
  const output = await handleUserPromptSubmit(
    {
      hook_event_name: "UserPromptSubmit",
      session_id: "session-4",
      prompt: "summarize this file",
    },
    config
  );
  const ctx = output?.hookSpecificOutput?.additionalContext || "";
  assert.ok(!ctx.includes("policy_update"), "context hints must not reference policy_update");
});

function v1Policy(name, statements) {
  return {
    schemaVersion: "armor.policy.v1",
    kind: "PolicyProfile",
    metadata: { name, description: "" },
    defaults: { decision: "allow", conflictResolution: "deny_overrides" },
    statements,
  };
}

test("handleUserPromptSubmit injects a capture-only intent directive under an all-allow policy (#294)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { planningEnabled: true, intentRequired: true });
  await savePolicyState(config.policyFile, {
    version: 1,
    policy: v1Policy("all-allow", [
      {
        id: "allow-all",
        effect: "permit",
        principal: { type: "agent", id: "claude-code" },
        action: { type: "tool", eq: "*" },
        resource: { type: "workspace", scope: "current" },
        conditions: [],
      },
    ]),
  });
  const output = await handleUserPromptSubmit(
    { hook_event_name: "UserPromptSubmit", session_id: "s-allow", prompt: "read the file" },
    config
  );
  const ctx = output?.hookSpecificOutput?.additionalContext || "";
  assert.ok(ctx.includes("register_intent_plan"));
  assert.match(ctx, /ArmorClaude intent capture is active/);
  assert.match(ctx, /The current policy blocks none of them/);
  assert.ok(!ctx.includes("will be blocked"));
});

test("handleUserPromptSubmit injects the intent directive when the policy enforces", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-test-"));
  const config = buildConfig(tmp, { planningEnabled: true, intentRequired: true });
  await savePolicyState(config.policyFile, {
    version: 1,
    policy: v1Policy("enforcing", [
      {
        id: "hold-bash",
        effect: "require_approval",
        principal: { type: "agent", id: "claude-code" },
        action: { type: "tool", eq: "Bash" },
        resource: { type: "workspace", scope: "current" },
        conditions: [],
      },
    ]),
  });
  const output = await handleUserPromptSubmit(
    { hook_event_name: "UserPromptSubmit", session_id: "s-enforce", prompt: "read the file" },
    config
  );
  const ctx = output?.hookSpecificOutput?.additionalContext || "";
  assert.ok(
    ctx.includes("register_intent_plan"),
    "intent directive should be injected when the policy enforces intent"
  );
});
