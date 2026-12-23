import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { updateRuntimeLocked } from "../scripts/lib/runtime-state.mjs";
import { daemonLogPath } from "../scripts/lib/daemon-log.mjs";
import {
  API_KEY,
  csrgToken,
  startBackend,
  startHookSession,
  waitFor,
} from "./helpers/hook-session.mjs";

const PLAN = { goal: "list files", steps: [{ action: "Bash", mcp: "claude-code" }] };

// regression: #558
test("the daemon's keeper mints a session a hook marked pending, and writes the token where hooks read it", async (t) => {
  const planId = randomUUID();
  const backend = await startBackend({
    "POST /v1/tokens": () => [
      200,
      {
        success: true,
        jwt_token: "jwt-from-keeper",
        plan_id: planId,
        plan_hash: "csrg-hash",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ],
  });
  const { dataDir, sessionId } = await startHookSession(t, backend);
  const runtimeFile = path.join(dataDir, "runtime.json");
  await updateRuntimeLocked(runtimeFile, (state) => {
    state.sessions[sessionId] = {
      updatedAt: Math.floor(Date.now() / 1000),
      keeper: {
        generation: 0,
        lastActivityAt: Date.now(),
        state: { kind: "pending", plan: PLAN, planHash: "local", attempts: 0, nextAttemptAt: 0 },
      },
    };
  });
  const session = () => JSON.parse(readFileSync(runtimeFile, "utf8")).sessions[sessionId];

  await waitFor(
    () => session()?.intentTokenRaw?.includes("jwt-from-keeper"),
    15_000,
    "the keeper's mint"
  );

  const mints = backend.requests.filter((r) => r.route === "POST /v1/tokens");
  assert.equal(mints.length, 1);
  assert.match(mints[0].transport, /^sdk\//);
  assert.deepEqual(mints[0].body.plan, PLAN);
  assert.equal(mints[0].body.context_id, sessionId);
  assert.equal(session().keeper.state.kind, "active");
  assert.deepEqual(session().allowedActions, ["bash"]);
  assert.ok(Number.isFinite(session().expiresAt));
});

// regression: #586
test("a second plan is re-anchored by the keeper with the session's token, and SessionEnd's revoke goes through the daemon", async (t) => {
  const planId = randomUUID();
  const backend = await startBackend({
    "POST /v1/tokens": () => csrgToken(planId, "jwt-session"),
    "POST /v1/trust/reanchor": () => [200, { trustId: "trust-1", delta: "d", plan_hash: "h2" }],
    "POST /v1/trust/revoke": () => [200, { trustId: "trust-2", delta: "d" }],
  });
  const { dataDir, sessionId, hook, tokenReady } = await startHookSession(t, backend);
  const runtimeFile = path.join(dataDir, "runtime.json");
  const session = () => JSON.parse(readFileSync(runtimeFile, "utf8")).sessions[sessionId];
  const bash = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };

  await hook(bash);
  await tokenReady();
  const revised = {
    goal: "list and count",
    steps: [
      { action: "Bash", mcp: "claude-code" },
      { action: "Read", mcp: "claude-code" },
    ],
  };
  writeFileSync(
    path.join(dataDir, `pending-plan.${sessionId}.json`),
    JSON.stringify({ sessionId, plan: revised, tokenRaw: "", allowedActions: ["bash", "read"] })
  );
  await hook(bash);
  await waitFor(
    () => backend.requests.some((r) => r.route === "POST /v1/trust/reanchor"),
    15_000,
    "the keeper's re-anchor"
  );
  await waitFor(() => session()?.keeper?.state?.kind === "active", 15_000, "the re-anchored token");

  const [reanchor] = backend.requests.filter((r) => r.route === "POST /v1/trust/reanchor");
  assert.equal(reanchor.body.token, "jwt-session");
  assert.deepEqual(reanchor.body.newPlan, revised);
  assert.deepEqual(session().plan, revised);
  assert.equal(JSON.parse(session().intentTokenRaw).jwtToken, "jwt-session");

  await hook({ hook_event_name: "SessionEnd", reason: "prompt_input_exit" });
  await waitFor(
    () => backend.requests.some((r) => r.route === "POST /v1/trust/revoke"),
    15_000,
    "the daemon's revoke"
  );
  const [revoke] = backend.requests.filter((r) => r.route === "POST /v1/trust/revoke");
  assert.equal(revoke.body.token, "jwt-session");
  assert.match(revoke.transport, /^sdk\//);
});

test("a plan is minted right after the tool call that made it, not on the keeper's next 5 s tick", async (t) => {
  const backend = await startBackend({ "POST /v1/tokens": () => csrgToken(randomUUID()) });
  const { hook } = await startHookSession(t, backend);

  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });

  await waitFor(
    () => backend.requests.some((r) => r.route === "POST /v1/tokens"),
    2_000,
    "the mint"
  );
});

test("a mint ArmorIQ refuses for a reason other than an outage is written to daemon.log, key masked", async (t) => {
  const backend = await startBackend({
    "POST /v1/tokens": () => [200, { success: false, message: `plan rejected for ${API_KEY}` }],
  });
  const { hook, dataDir } = await startHookSession(t, backend);
  const log = () => {
    try {
      return readFileSync(daemonLogPath(dataDir), "utf8");
    } catch {
      return "";
    }
  };

  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });

  await waitFor(() => log().includes("ArmorIQ call failed"), 10_000, "the daemon.log line");
  assert.match(
    log(),
    /InvalidTokenException: Token issuance failed: plan rejected for \[redacted\]/
  );
  assert.doesNotMatch(log(), new RegExp(API_KEY));
});

// regression: armoriq-sdk-customer-ts#864
test("a re-anchored session keeps the policy the keeper mints with, so its next refresh sends it", async (t) => {
  const backend = await startBackend({
    "POST /v1/tokens": () => csrgToken(randomUUID(), "jwt-session"),
    "POST /v1/trust/reanchor": () => [200, { trustId: "trust-1", delta: "d", plan_hash: "h2" }],
  });
  const { dataDir, sessionId, hook, tokenReady } = await startHookSession(t, backend);
  const keeper = () =>
    JSON.parse(readFileSync(path.join(dataDir, "runtime.json"), "utf8")).sessions[sessionId].keeper;
  const bash = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };
  await hook(bash);
  await tokenReady();
  const [mint] = backend.requests.filter((r) => r.route === "POST /v1/tokens");
  assert.ok(mint.body.policy, "the first mint sends a policy");
  const revised = {
    goal: "list and count",
    steps: [
      { action: "Bash", mcp: "claude-code" },
      { action: "Read", mcp: "claude-code" },
    ],
  };
  writeFileSync(
    path.join(dataDir, `pending-plan.${sessionId}.json`),
    JSON.stringify({ sessionId, plan: revised, tokenRaw: "", allowedActions: ["bash", "read"] })
  );

  await hook(bash);
  await waitFor(
    () => keeper()?.state?.kind === "active" && keeper().state.plan.steps.length === 2,
    15_000,
    "the re-anchored token"
  );

  assert.deepEqual(keeper().state.mint?.policy, mint.body.policy);
});
