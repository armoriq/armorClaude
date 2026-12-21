import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { updateRuntimeLocked } from "../scripts/lib/runtime-state.mjs";
import { startBackend, startHookSession, waitFor } from "./helpers/hook-session.mjs";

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
