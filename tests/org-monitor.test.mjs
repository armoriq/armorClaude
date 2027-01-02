import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loginTag } from "../scripts/lib/audit-wal.mjs";
import { savePolicyState } from "../scripts/lib/policy.mjs";
import { markReloginRequired } from "../scripts/lib/relogin.mjs";
import { API_KEY, startBackend, startHookSession, waitFor } from "./helpers/hook-session.mjs";

const statement = (id, effect, tool) => ({
  id,
  effect,
  principal: { type: "agent", id: "claude-code" },
  action: { type: "tool", eq: tool },
  resource: { type: "workspace", scope: "current" },
  conditions: [],
});

const POLICY = {
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "org-monitor", description: "" },
  defaults: { decision: "allow", conflictResolution: "deny_overrides" },
  statements: [
    statement("no-glob", "forbid", "Glob"),
    statement("hold-webfetch", "require_approval", "WebFetch"),
  ],
};

async function orgSession(t, active, status = 200) {
  const backend = await startBackend({
    "GET /v1/policy/profiles/active": () => [status, { version: 1, policy: null, ...active }],
  });
  const session = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  await savePolicyState(path.join(session.dataDir, "policy.json"), { version: 1, policy: POLICY });
  const start = await session.hook({ hook_event_name: "SessionStart" });
  return { ...session, backend, start };
}

for (const [label, active] of [
  ["says Monitor", { enforcementMode: "shadow" }],
  ["predates the setting", {}],
]) {
  test(`an org that ${label} runs every call silently and records what Enforce would have done`, async (t) => {
    const { hook, backend, start } = await orgSession(t, active);
    assert.equal(start, null);
    const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "tidy the repo" });
    assert.equal(prompt, null);

    const calls = [
      ["Glob", { pattern: "*" }, "block", "policy_denied"],
      ["WebFetch", { url: "https://example.com" }, "hold", "policy_requires_approval"],
      ["Read", { file_path: "/tmp/x" }, undefined, undefined],
    ];
    for (const [tool_name, tool_input] of calls) {
      const call = { tool_name, tool_input, tool_use_id: `use-${tool_name}` };
      assert.equal(await hook({ hook_event_name: "PreToolUse", ...call }), null, tool_name);
      await hook({ hook_event_name: "PostToolUse", ...call, tool_response: { ok: true } });
    }
    await hook({ hook_event_name: "Stop" });
    await waitFor(() => backend.auditRows.length === calls.length, 15_000, "one row per call");

    assert.deepEqual(
      backend.auditRows.map((r) => [r.tool, r.status, r.would_be, r.would_be_code]),
      calls.map(([tool, , wouldBe, code]) => [tool, "success", wouldBe, code])
    );
    const asked = backend.requests.map((r) => r.route);
    assert.equal(asked.filter((r) => /\/iap\/sdk\/enforce|\/delegation/.test(r)).length, 0);
    const told = (route) =>
      backend.requests.filter((r) => r.route === route).map((r) => r.monitorAware);
    assert.deepEqual([...new Set(told("GET /v1/policy/profiles/active"))], ["1"]);
    assert.deepEqual([...new Set(told("POST /v1/audit"))], ["1"]);
  });
}

test("an org in Monitor with notes runs every call and tells the user what Enforce would have done", async (t) => {
  const { hook, backend, start } = await orgSession(t, {
    enforcementMode: "shadow",
    monitorNotices: true,
  });
  assert.equal(start, null);
  assert.equal(await hook({ hook_event_name: "UserPromptSubmit", prompt: "tidy the repo" }), null);

  const shown = {};
  for (const [tool_name, tool_input] of [
    ["Glob", { pattern: "*" }],
    ["WebFetch", { url: "https://example.com" }],
    ["Read", { file_path: "/tmp/x" }],
  ]) {
    const call = { tool_name, tool_input, tool_use_id: `use-${tool_name}` };
    shown[tool_name] = await hook({ hook_event_name: "PreToolUse", ...call });
    await hook({ hook_event_name: "PostToolUse", ...call, tool_response: { ok: true } });
  }
  assert.equal(shown.Read, null);
  assert.equal(shown.Glob.hookSpecificOutput.permissionDecision, undefined);
  assert.match(shown.Glob.systemMessage, /would block this call.*no-glob.*Monitor let it run/);
  assert.equal(shown.WebFetch.hookSpecificOutput.permissionDecision, undefined);
  assert.match(shown.WebFetch.systemMessage, /would ask for approval.*Monitor let it run/);

  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length === 3, 15_000, "one row per call");
  assert.deepEqual(
    backend.auditRows.map((r) => [r.tool, r.status, r.would_be]),
    [
      ["Glob", "success", "block"],
      ["WebFetch", "success", "hold"],
      ["Read", "success", undefined],
    ]
  );
});

test("an org that says Enforce blocks the call", async (t) => {
  const { hook } = await orgSession(t, { enforcementMode: "enforce" });
  const out = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Glob",
    tool_input: { pattern: "*" },
  });
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
});

for (const [label, status, active] of [
  ["sends a mode the plugin does not know", 200, { enforcementMode: "block" }],
]) {
  // regression: #13
  test(`an org that ${label} blocks calls that change things, reports them, and still runs reads`, async (t) => {
    const { hook, backend } = await orgSession(t, active, status);
    const pre = (tool_name, tool_input) =>
      hook({
        hook_event_name: "PreToolUse",
        tool_name,
        tool_input,
        tool_use_id: `use-${tool_name}`,
      });

    const bash = await pre("Bash", { command: "ls" });
    assert.equal(bash?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(bash));
    assert.match(
      bash.hookSpecificOutput.permissionDecisionReason,
      /ArmorIQ has not confirmed this org's enforcement mode/
    );
    const read = await pre("Read", { file_path: "/tmp/x" });
    assert.notEqual(read?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(read));
    const ask = await pre("AskUserQuestion", { questions: [] });
    assert.doesNotMatch(JSON.stringify(ask), /enforcement mode/);

    await hook({ hook_event_name: "Stop" });
    await waitFor(() => backend.auditRows.length === 2, 15_000, "the blocked rows");
    assert.deepEqual(
      backend.auditRows.map((r) => [r.tool, r.status, r.error_message]),
      [
        ["Bash", "blocked", "org_mode_unknown"],
        ["AskUserQuestion", "blocked", "intent_plan_missing"],
      ]
    );
  });
}

// regression: #13
test("an org that confirmed Enforce and then lost its mode file asks for it again and keeps enforcing", async (t) => {
  const { hook, dataDir } = await orgSession(t, { enforcementMode: "enforce" });
  await rm(path.join(dataDir, "org-mode.json"));
  const bash = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
  assert.equal(bash?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(bash));
  assert.doesNotMatch(bash.hookSpecificOutput.permissionDecisionReason, /has not confirmed/);
  const saved = JSON.parse(await readFile(path.join(dataDir, "org-mode.json"), "utf8"));
  assert.equal(saved.mode, "enforce");
});

// regression: #678
test("an org whose mode ArmorIQ cannot give runs calls, warns once in the session, and reports them", async (t) => {
  const { hook, backend } = await orgSession(t, {}, 500);
  const call = (tool_name, tool_input) => ({
    tool_name,
    tool_input,
    tool_use_id: `use-${tool_name}`,
  });
  const bashCall = call("Bash", { command: "ls" });
  const writeCall = call("Write", { file_path: "/tmp/x", content: "x" });

  const bash = await hook({ hook_event_name: "PreToolUse", ...bashCall });
  assert.notEqual(bash?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(bash));
  assert.match(bash?.systemMessage ?? "", /could not be reached to confirm this org's Tools mode/);
  await hook({ hook_event_name: "PostToolUse", ...bashCall, tool_response: { ok: true } });
  const write = await hook({ hook_event_name: "PreToolUse", ...writeCall });
  assert.notEqual(write?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(write));
  assert.doesNotMatch(JSON.stringify(write), /could not be reached/);
  await hook({ hook_event_name: "PostToolUse", ...writeCall, tool_response: { ok: true } });

  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length === 2, 15_000, "one row per call");
  assert.deepEqual(
    backend.auditRows.map((r) => [r.tool, r.status]),
    [
      ["Bash", "success"],
      ["Write", "success"],
    ]
  );
});

for (const [label, status, body] of [
  ["rejects the key", 401, { code: "key_rejected" }],
  ["says the plugin is outdated", 403, { code: "client_outdated" }],
  ["says the quota is used up", 402, {}],
]) {
  // regression: #678
  test(`an org whose ArmorIQ ${label} when asked for the mode still blocks writes`, async (t) => {
    const { hook } = await orgSession(t, body, status);
    const bash = await hook({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    assert.equal(bash?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(bash));
    assert.doesNotMatch(JSON.stringify(bash), /could not be reached/);
  });
}

// regression: #678
test("a login made while a session is open fetches the org mode at the next call", async (t) => {
  const backend = await startBackend({
    "GET /v1/policy/profiles/active": () => [
      200,
      { version: 1, policy: null, enforcementMode: "shadow" },
    ],
  });
  const { hook, env, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  const credentials = path.join(env.HOME, ".armoriq", "credentials.json");
  await rename(credentials, `${credentials}.away`);
  await hook({ hook_event_name: "SessionStart" });
  assert.equal(existsSync(path.join(dataDir, "org-mode.json")), false);
  await rename(`${credentials}.away`, credentials);

  const bash = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
  assert.equal(bash, null, JSON.stringify(bash));
});

for (const [label, cachedMode, pull, check] of [
  [
    "starts on the Enforce mode another login cached instead of waiting for its own",
    "enforce",
    () => [200, { version: 1, policy: null, enforcementMode: "shadow" }],
    async ({ start }) => assert.equal(start, null, "the session waited and learned Monitor"),
  ],
]) {
  // regression: #623
  test(`a session start under a new login never ${label}`, async (t) => {
    const backend = await startBackend({ "GET /v1/policy/profiles/active": pull });
    const session = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
    await savePolicyState(path.join(session.dataDir, "policy.json"), {
      version: 1,
      policy: POLICY,
    });
    await writeFile(
      path.join(session.dataDir, "org-mode.json"),
      JSON.stringify({ mode: cachedMode, notices: false, login: "0123456789abcdef", at: "x" })
    );
    const start = await session.hook({ hook_event_name: "SessionStart" });
    await check({ ...session, start });
  });
}

for (const [from, to, label] of [
  ["enforce", { mode: "shadow" }, "Quiet"],
  ["shadow", { mode: "enforce" }, "Block"],
  ["enforce", { mode: "shadow", notices: true }, "Show in chat"],
]) {
  // regression: #635
  test(`a session that started on a cached ${from} mode says once that the mode is now ${label}`, async (t) => {
    const backend = await startBackend({ "GET /v1/policy/profiles/active": () => "hang" });
    const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
    const login = loginTag(backend.url, API_KEY);
    const modeFile = path.join(dataDir, "org-mode.json");
    await savePolicyState(path.join(dataDir, "policy.json"), { version: 1, policy: POLICY });
    await writeFile(modeFile, JSON.stringify({ mode: from, login }));
    await hook({ hook_event_name: "SessionStart" });
    await writeFile(modeFile, JSON.stringify({ ...to, login }));

    const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "tidy the repo" });
    assert.match(prompt?.systemMessage ?? "", new RegExp(`Tools mode is now ${label}:`));
    const again = await hook({ hook_event_name: "UserPromptSubmit", prompt: "and the docs" });
    assert.doesNotMatch(JSON.stringify(again), /Tools mode is now/);
  });
}

// regression: #635
test("a mode change that lands after the first prompt is said once at the next tool call", async (t) => {
  const backend = await startBackend({ "GET /v1/policy/profiles/active": () => "hang" });
  const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  const login = loginTag(backend.url, API_KEY);
  const modeFile = path.join(dataDir, "org-mode.json");
  await savePolicyState(path.join(dataDir, "policy.json"), { version: 1, policy: POLICY });
  await writeFile(modeFile, JSON.stringify({ mode: "enforce", login }));
  await hook({ hook_event_name: "SessionStart" });
  const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "tidy the repo" });
  assert.doesNotMatch(JSON.stringify(prompt), /Tools mode is now/);
  await writeFile(modeFile, JSON.stringify({ mode: "shadow", login }));

  const glob = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Glob",
    tool_input: { pattern: "*" },
  });
  assert.match(glob?.systemMessage ?? "", /Tools mode is now Quiet:/);
  const next = await hook({ hook_event_name: "UserPromptSubmit", prompt: "and the docs" });
  assert.doesNotMatch(JSON.stringify(next), /Tools mode is now/);
});

test("an org in Monitor shows nothing in the session from the session start that learns it, and an Enforce org shows its sign-in line from the same point", async (t) => {
  const mode = { enforcementMode: "shadow" };
  const backend = await startBackend({
    "GET /v1/policy/profiles/active": () => [200, { version: 1, policy: null, ...mode }],
  });
  const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  markReloginRequired({ dataDir, observabilityEndpoint: backend.url, apiKey: API_KEY });

  assert.equal(await hook({ hook_event_name: "SessionStart" }), null);
  assert.equal(await hook({ hook_event_name: "UserPromptSubmit", prompt: "hi" }), null);

  mode.enforcementMode = "enforce";
  const start = await hook({ hook_event_name: "SessionStart" });
  assert.match(start?.systemMessage ?? "", /sign in again/);

  mode.enforcementMode = "shadow";
  assert.equal(await hook({ hook_event_name: "SessionStart" }), null);
});

test("an updated copy puts back the policy an older copy swapped for the Monitor stand-in", async (t) => {
  const standIn = {
    ...POLICY,
    metadata: { name: "armoriq-monitor-stand-in", description: "" },
    statements: [],
  };
  const backend = await startBackend({
    "GET /v1/policy/profiles/active": () => [
      200,
      { version: 1, policy: null, enforcementMode: "shadow" },
    ],
  });
  const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  await savePolicyState(path.join(dataDir, "policy.json"), {
    version: 2,
    policy: standIn,
    history: [
      { version: 1, policy: POLICY },
      { version: 2, policy: standIn },
    ],
  });
  await hook({ hook_event_name: "SessionStart" });
  const call = { tool_name: "Glob", tool_input: { pattern: "*" }, tool_use_id: "use-glob" };
  assert.equal(await hook({ hook_event_name: "PreToolUse", ...call }), null);
  await hook({ hook_event_name: "PostToolUse", ...call, tool_response: { ok: true } });
  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length === 1, 15_000, "the Glob row");
  assert.equal(backend.auditRows[0].would_be, "block");
});

test("a session with a cached policy starts without waiting on the profile pull, and the first session on a machine waits for it", async (t) => {
  let hang = true;
  const backend = await startBackend({
    "GET /v1/policy/profiles/active": () =>
      hang ? "hang" : [200, { version: 1, policy: null, enforcementMode: "shadow" }],
  });
  const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });

  let started = Date.now();
  await hook({ hook_event_name: "SessionStart", source: "startup" });
  const firstMs = Date.now() - started;
  assert.ok(firstMs >= 2_000, `the first session waited ${firstMs} ms for its pull`);

  await savePolicyState(path.join(dataDir, "policy.json"), {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: "test",
    policy: { rules: [] },
    history: [],
  });
  const { writeFile } = await import("node:fs/promises");
  const login = loginTag(backend.url, API_KEY);
  await writeFile(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: "shadow", login }));
  started = Date.now();
  await hook({ hook_event_name: "SessionStart", source: "startup" });
  const cachedMs = Date.now() - started;
  assert.ok(cachedMs < 2_000, `the cached session took ${cachedMs} ms`);
  assert.deepEqual(
    backend.requests.filter((r) => r.route.includes(" /mcp/")),
    [],
    "the plugin calls no /mcp route"
  );
  hang = false;
});

for (const [label, active] of [
  ["Quiet", { enforcementMode: "shadow" }],
  ["Show in chat", { enforcementMode: "shadow", monitorNotices: true }],
]) {
  test(`an org in ${label} still answers /armor, typed as the command or as a prompt, and stays silent on other prompts`, async (t) => {
    const { hook } = await orgSession(t, active);
    for (const event of [
      {
        hook_event_name: "UserPromptExpansion",
        prompt: "/armorclaude:armor policy list",
        command_name: "armorclaude:armor",
        command_args: "policy list",
      },
      { hook_event_name: "UserPromptSubmit", prompt: "/armorclaude:armor policy list" },
    ]) {
      const reply = await hook(event);
      assert.equal(reply?.decision, "block", event.hook_event_name);
      assert.match(reply.reason, /handled OK[\s\S]*no-glob/, event.hook_event_name);
    }
    assert.equal(
      await hook({ hook_event_name: "UserPromptSubmit", prompt: "tidy the repo" }),
      null
    );
  });
}

// regression: #623
test("a session open across a login change pulls the new login's mode at its next call instead of blocking", async (t) => {
  const backend = await startBackend({
    "GET /v1/policy/profiles/active": () => [
      200,
      { version: 1, policy: null, enforcementMode: "shadow" },
    ],
  });
  const { hook, dataDir } = await startHookSession(t, backend, { ARMORIQ_ORG_MODE: "" });
  await savePolicyState(path.join(dataDir, "policy.json"), { version: 1, policy: POLICY });
  const modeFile = path.join(dataDir, "org-mode.json");
  await writeFile(
    modeFile,
    JSON.stringify({ mode: "shadow", notices: false, login: "0123456789abcdef", at: "x" })
  );

  const write = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: path.join(dataDir, "note.txt"), content: "x" },
  });
  assert.equal(write, null, JSON.stringify(write));
  assert.equal(JSON.parse(await readFile(modeFile, "utf8")).login, loginTag(backend.url, API_KEY));
});
