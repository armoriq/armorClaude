import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { edgeFor, plugin } from "../scripts/lib/edge.mjs";
import { keeperLogin, keeperRequest, queueRevoke } from "../scripts/lib/keeper-session.mjs";
import { updateRuntimeLocked } from "../scripts/lib/runtime-state.mjs";
import { runtimeSessionStore } from "../scripts/lib/session-store.mjs";
import { sendQueuedRevokesFor } from "../scripts/lib/trust-ops.mjs";
import { csrgToken, startBackend } from "./helpers/hook-session.mjs";
import { loadConfigWithLogins } from "./helpers/login-profile.mjs";

const KEY_A = "ak_test_loginaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "ak_test_loginbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PLAN = { goal: "list files", steps: [{ action: "Bash", mcp: "claude-code" }] };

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
