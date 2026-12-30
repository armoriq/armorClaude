import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { edgeFor, plugin } from "../scripts/lib/edge.mjs";
import { keeperLogin, keeperRequest, queueRevoke } from "../scripts/lib/keeper-session.mjs";
import { handlePreToolUse, handleSessionEnd } from "../scripts/lib/engine.mjs";
import { updateRuntimeLocked } from "../scripts/lib/runtime-state.mjs";
import { runtimeSessionStore } from "../scripts/lib/session-store.mjs";
import { sendQueuedRevokesFor } from "../scripts/lib/trust-ops.mjs";
import { savePolicyState } from "../scripts/lib/policy.mjs";
import {
  API_KEY,
  boundPlan,
  csrgReanchor,
  csrgToken,
  startBackend,
  startHookSession,
} from "./helpers/hook-session.mjs";
import { loadConfigWithLogins } from "./helpers/login-profile.mjs";

const KEY_A = "ak_test_loginaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "ak_test_loginbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PLAN = boundPlan("list files", ["Bash", { command: { lit: "ls" } }]);

// The daemon's keeper loop, once: every login it knows ticks in turn, then sends its revokes.
async function daemonTick(configs) {
  for (const cfg of configs) {
    await plugin().tick({
      store: runtimeSessionStore(cfg),
      edge: edgeFor(cfg, { inProcessHook: false }),
      userId: cfg.userId,
      agentId: cfg.agentId,
      validitySeconds: cfg.validitySeconds,
    });
    await sendQueuedRevokesFor(cfg);
  }
}

// regression: #628
test("with two logins, the keeper mints and revokes each session with its own login's key", async (t) => {
  const calls = [];
  const keyOf = (req) => req.headers["x-api-key"] ?? req.headers.authorization ?? "";
  const login = (req) =>
    keyOf(req).includes(KEY_A) ? "A" : keyOf(req).includes(KEY_B) ? "B" : "?";
  const backend = await startBackend({
    "POST /v1/tokens": (body, req) => {
      calls.push(["mint", login(req), body.context_id]);
      return csrgToken(randomUUID(), `jwt-${login(req)}`);
    },
    "POST /v1/trust/revoke": (body, req) => {
      calls.push(["revoke", login(req)]);
      return [200, { trustId: randomUUID(), delta: "d" }];
    },
  });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "keeper-two-logins-"));
  t.after(async () => {
    await backend.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const env = {
    CLAUDE_PLUGIN_DATA: dataDir,
    ARMORIQ_ENV: "local",
    ARMORIQ_ORG_MODE: "enforce",
    ARMORIQ_BACKEND_URL: backend.url,
    ARMORIQ_CSRG_URL: backend.url,
    ARMORIQ_PROXY_URL: backend.url,
  };
  const A = loadConfigWithLogins([{ backend: backend.url, apiKey: KEY_A }], env);
  const B = loadConfigWithLogins([{ backend: backend.url, apiKey: KEY_B }], env);
  assert.notEqual(keeperLogin(A), keeperLogin(B));

  const sessionId = randomUUID();
  await updateRuntimeLocked(A.runtimeFile, (state) => {
    state.sessions[sessionId] = {
      updatedAt: Math.floor(Date.now() / 1000),
      keeper: keeperRequest(null, PLAN, { login: keeperLogin(B) }),
    };
  });

  await daemonTick([A, B]);
  const session = JSON.parse(readFileSync(A.runtimeFile, "utf8")).sessions[sessionId];
  assert.deepEqual(
    calls,
    [["mint", "B", sessionId]],
    "only login B mints the session it asked for"
  );
  assert.equal(session.keeper.state.kind, "active");
  assert.equal(session.keeper.login, keeperLogin(B), "the tag survives the keeper's update");
  assert.equal(session.apiKeyPrefix, KEY_B.slice(0, 16));

  const token = JSON.parse(session.intentTokenRaw);
  queueRevoke(B, token, "session-ended");
  queueRevoke(A, token, "session-ended");
  calls.length = 0;
  await sendQueuedRevokesFor(B);
  assert.deepEqual(calls, [["revoke", "B"]], "B sends only its own revoke and leaves A's queued");
  assert.match(
    readFileSync(path.join(dataDir, "revoke-requests.jsonl"), "utf8"),
    new RegExp(keeperLogin(A))
  );
  await sendQueuedRevokesFor(A);
  assert.deepEqual(calls, [
    ["revoke", "B"],
    ["revoke", "A"],
  ]);
  assert.equal(
    existsSync(path.join(dataDir, "revoke-requests.jsonl")),
    false,
    "every revoke was sent once"
  );
});

async function twoLogins(t, extraRoutes = {}) {
  const calls = [];
  const keyOf = (req) => req.headers["x-api-key"] ?? req.headers.authorization ?? "";
  const login = (req) =>
    keyOf(req).includes(KEY_A) ? "A" : keyOf(req).includes(KEY_B) ? "B" : "?";
  const backend = await startBackend({
    "POST /v1/tokens": (body, req) => {
      calls.push(["mint", login(req)]);
      return csrgToken(randomUUID(), `jwt-${login(req)}`);
    },
    "POST /v1/trust/reanchor": (body, req) => {
      calls.push(["reanchor", login(req)]);
      return csrgReanchor(body);
    },
    ...extraRoutes,
  });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "keeper-two-logins-"));
  t.after(async () => {
    await backend.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const env = {
    CLAUDE_PLUGIN_DATA: dataDir,
    ARMORIQ_ENV: "local",
    ARMORIQ_ORG_MODE: "enforce",
    ARMORIQ_BACKEND_URL: backend.url,
    ARMORIQ_CSRG_URL: backend.url,
    ARMORIQ_PROXY_URL: backend.url,
  };
  const A = loadConfigWithLogins([{ backend: backend.url, apiKey: KEY_A }], env);
  const B = loadConfigWithLogins([{ backend: backend.url, apiKey: KEY_B }], env);
  return { calls, A, B };
}

// regression: #636
test("a session open across a login change is minted again by the new login, never re-anchored with the old token", async (t) => {
  const { calls, A, B } = await twoLogins(t);
  const sessionId = randomUUID();
  const read = () => JSON.parse(readFileSync(A.runtimeFile, "utf8")).sessions[sessionId];
  await updateRuntimeLocked(A.runtimeFile, (state) => {
    state.sessions[sessionId] = {
      updatedAt: Math.floor(Date.now() / 1000),
      keeper: keeperRequest(null, PLAN, { login: keeperLogin(A) }),
    };
  });
  await daemonTick([A]);
  assert.equal(read().keeper.state.kind, "active");
  calls.length = 0;

  const holdMemo = { call: { delegationId: "deleg-1" } };
  const own = { keeper: { ...read().keeper, holdMemo } };
  const revised = keeperRequest(own, boundPlan("edit", ["Edit"]), { login: keeperLogin(A) });
  assert.equal(revised.state.token.jwtToken, "jwt-A", "under A a new plan is re-anchored");
  assert.deepEqual(revised.holdMemo, holdMemo, "a call already held keeps its approval");

  const samePlan = keeperRequest(read(), PLAN, { login: keeperLogin(B) });
  assert.equal(samePlan?.state.kind, "pending", "the same plan under B is minted again, not kept");
  const NEW_PLAN = boundPlan("edit a file", ["Edit"]);
  const newPlan = keeperRequest(read(), NEW_PLAN, { login: keeperLogin(B) });
  assert.equal(newPlan.state.kind, "pending", "a new plan under B is minted, not re-anchored");
  assert.equal(newPlan.state.token, undefined, "A's token is not carried");

  await updateRuntimeLocked(A.runtimeFile, (state) => {
    state.sessions[sessionId] = { ...state.sessions[sessionId], keeper: newPlan };
  });
  await daemonTick([A, B]);
  assert.deepEqual(calls, [["mint", "B"]]);
  assert.equal(read().keeper.login, keeperLogin(B));
  assert.match(read().intentTokenRaw, /jwt-B/);
  assert.equal(read().apiKeyPrefix, KEY_B.slice(0, 16));
});

// regression: #637
test("SessionEnd under a new login queues the revoke for the login that minted the token", async (t) => {
  const revokes = [];
  const { A, B } = await twoLogins(t, {
    "POST /v1/trust/revoke": (body, req) => {
      revokes.push(String(req.headers["x-api-key"] ?? "").includes(KEY_A) ? "A" : "B");
      return [200, { trustId: randomUUID(), delta: "d" }];
    },
  });
  const sessionId = randomUUID();
  await updateRuntimeLocked(B.runtimeFile, (state) => {
    state.sessions[sessionId] = {
      updatedAt: Math.floor(Date.now() / 1000),
      intentTokenRaw: JSON.stringify({ tokenId: "tok-a", jwtToken: "jwt-A", planId: "p1" }),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      keeper: {
        generation: 1,
        lastActivityAt: Date.now(),
        login: keeperLogin(A),
        state: { kind: "active" },
      },
    };
  });

  await handleSessionEnd(
    { hook_event_name: "SessionEnd", session_id: sessionId },
    { ...B, autoRevokeOnEnd: true }
  );
  const line = JSON.parse(readFileSync(path.join(B.dataDir, "revoke-requests.jsonl"), "utf8"));
  assert.equal(line.login, keeperLogin(A));
  await sendQueuedRevokesFor(B);
  assert.deepEqual(revokes, [], "B leaves A's revoke queued");
  await sendQueuedRevokesFor(A);
  assert.deepEqual(revokes, ["A"]);
});

// regression: #638
test("the keeper record a PreToolUse hook writes carries the hook's login", async (t) => {
  const backend = await startBackend({ "POST /v1/tokens": () => csrgToken(randomUUID()) });
  const { hook, dataDir, sessionId } = await startHookSession(t, backend);
  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  const record = JSON.parse(readFileSync(path.join(dataDir, "runtime.json"), "utf8")).sessions[
    sessionId
  ]?.keeper;
  assert.equal(record?.login, keeperLogin({ backendEndpoint: backend.url, apiKey: API_KEY }));
});

// regression: #642
test("a login change queues a revoke of the old login's token, sent with the old login's key", async (t) => {
  const { calls, A, B } = await twoLogins(t, {
    "POST /v1/trust/revoke": (body, req) => {
      const key = String(req.headers["x-api-key"] ?? "");
      calls.push(["revoke", key.includes(KEY_A) ? "A" : "B", JSON.stringify(body)]);
      return [200, { trustId: randomUUID(), delta: "d" }];
    },
  });
  const sessionId = randomUUID();
  await updateRuntimeLocked(A.runtimeFile, (state) => {
    state.sessions[sessionId] = {
      updatedAt: Math.floor(Date.now() / 1000),
      keeper: keeperRequest(null, PLAN, { login: keeperLogin(A) }),
    };
  });
  await daemonTick([A]);
  calls.length = 0;

  await handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "ls" },
    },
    B
  );
  await daemonTick([A, B]);
  const revokes = calls.filter(([kind]) => kind === "revoke");
  assert.deepEqual(
    revokes.map(([, who]) => who),
    ["A"],
    "A's tick revokes A's token"
  );
  assert.match(revokes[0][2], /jwt-A/);
});

// regression: #642
async function planModeFile(t) {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "keeper-plans-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });
  mkdirSync(path.join(configDir, "plans"));
  writeFileSync(
    path.join(configDir, "plans", "plan-s.md"),
    `\`\`\`json\n${JSON.stringify({ goal: "edit", steps: [{ action: "Edit", arguments: { file_path: "/a" } }] })}\n\`\`\``
  );
}

const exitPlanMode = (sessionId, config) =>
  handlePreToolUse(
    {
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      transcript_path: "/x/sessions/plan-s.jsonl",
      tool_name: "ExitPlanMode",
      tool_input: {},
    },
    config
  );

test("ExitPlanMode under a new login tags the record with it and hands the old token to the old login", async (t) => {
  const { A, B } = await twoLogins(t);
  await planModeFile(t);
  const sessionId = randomUUID();
  const read = () => JSON.parse(readFileSync(A.runtimeFile, "utf8")).sessions[sessionId];
  await updateRuntimeLocked(A.runtimeFile, (state) => {
    state.sessions[sessionId] = {
      updatedAt: Math.floor(Date.now() / 1000),
      lastPrompt: "edit the file",
      turn: 3,
      keeper: keeperRequest(null, PLAN, { login: keeperLogin(A) }),
    };
  });
  await daemonTick([A]);

  await exitPlanMode(sessionId, B);
  assert.equal(read().keeper.login, keeperLogin(B));
  assert.equal(read().keeper.state.kind, "pending");
  assert.equal(read().keeper.state.mint.trigger.turn, 3);
  assert.equal(read().intentTokenRaw, "", "A's token is not left for B's SessionEnd");
  const queued = JSON.parse(readFileSync(path.join(A.dataDir, "revoke-requests.jsonl"), "utf8"));
  assert.equal(queued.login, keeperLogin(A));
  assert.match(queued.token.jwtToken, /jwt-A/);
});

// regression: #665
test("ExitPlanMode after the token expired asks for a new token, not a re-anchor", async (t) => {
  const { A } = await twoLogins(t);
  await planModeFile(t);
  const sessionId = randomUUID();
  const read = () => JSON.parse(readFileSync(A.runtimeFile, "utf8")).sessions[sessionId];
  const seed = (session) =>
    updateRuntimeLocked(A.runtimeFile, (state) => {
      state.sessions[sessionId] = { ...state.sessions[sessionId], ...session };
    });
  await seed({
    updatedAt: Math.floor(Date.now() / 1000),
    keeper: keeperRequest(null, PLAN, { login: keeperLogin(A) }),
  });
  await daemonTick([A]);
  await seed({ expiresAt: Math.floor(Date.now() / 1000) - 60 });
  await exitPlanMode(sessionId, A);
  assert.deepEqual([read().keeper.state.kind, read().intentTokenRaw], ["pending", ""]);
});

test("an unplanned call whose tool name is too long to sign asks for no token and is not stopped", async (t) => {
  const { A } = await twoLogins(t);
  const call = { hook_event_name: "PreToolUse", tool_name: "T".repeat(257), tool_input: {} };
  assert.equal(await handlePreToolUse({ ...call, session_id: randomUUID() }, A), null);
});

test("a plan registered with no prompt known keeps the trigger the token was signed for", () => {
  const trigger = { turn: 2, request_sha256: "a".repeat(64) };
  const state = { kind: "active", plan: PLAN, token: { jwtToken: "j" }, mint: { trigger } };
  const next = keeperRequest({ keeper: { state } }, boundPlan("edit a file", ["Edit"]));
  assert.deepEqual([next.state.kind, next.state.mint], ["pending_reanchor", { trigger }]);
});

// regression: #641
test("an Enforce session that requires intent is minted by the new login once it registers a plan", async (t) => {
  const { calls, A, B } = await twoLogins(t);
  await savePolicyState(B.policyFile, {
    version: 1,
    policy: {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name: "confirmed", description: "" },
      defaults: { decision: "allow", conflictResolution: "deny_overrides" },
      statements: [
        {
          id: "hold-webfetch",
          effect: "require_approval",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", eq: "WebFetch" },
          resource: { type: "workspace", scope: "current" },
          conditions: [],
        },
      ],
    },
  });
  const sessionId = randomUUID();
  const bash = {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    tool_name: "Bash",
    tool_input: { command: "ls" },
  };
  const registerPlan = () =>
    writeFileSync(
      path.join(B.dataDir, `pending-plan.${sessionId}.json`),
      JSON.stringify({ sessionId, plan: PLAN })
    );
  registerPlan();
  await handlePreToolUse(bash, A);
  await daemonTick([A]);
  assert.equal(await handlePreToolUse(bash, A), null, "A's session runs on A's token");
  calls.length = 0;

  registerPlan();
  await handlePreToolUse(bash, B);
  await daemonTick([A, B]);
  assert.deepEqual(calls, [["mint", "B"]]);
  assert.equal(await handlePreToolUse(bash, B), null, "B's token allows the call");
});

// regression: #641
test("an Enforce session denied for a missing plan after a login change queues the old token's revoke once", async (t) => {
  const { A, B } = await twoLogins(t);
  await savePolicyState(B.policyFile, {
    version: 1,
    policy: {
      schemaVersion: "armor.policy.v1",
      kind: "PolicyProfile",
      metadata: { name: "confirmed", description: "" },
      defaults: { decision: "allow", conflictResolution: "deny_overrides" },
      statements: [
        {
          id: "hold-webfetch",
          effect: "require_approval",
          principal: { type: "agent", id: "claude-code" },
          action: { type: "tool", eq: "WebFetch" },
          resource: { type: "workspace", scope: "current" },
          conditions: [],
        },
      ],
    },
  });
  const sessionId = randomUUID();
  const bash = {
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    tool_name: "Bash",
    tool_input: { command: "ls" },
  };
  writeFileSync(
    path.join(B.dataDir, `pending-plan.${sessionId}.json`),
    JSON.stringify({ sessionId, plan: PLAN })
  );
  await handlePreToolUse(bash, A);
  await daemonTick([A]);

  for (let i = 0; i < 3; i++)
    assert.match(JSON.stringify(await handlePreToolUse(bash, B)), /intent plan missing/);
  const queued = readFileSync(path.join(B.dataDir, "revoke-requests.jsonl"), "utf8")
    .trim()
    .split("\n");
  assert.equal(queued.length, 1);
  assert.match(queued[0], /jwt-A/);
});
