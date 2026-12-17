import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { startBackend, startHookSession } from "./helpers/hook-session.mjs";

const sdkToken = (n) => ({
  tokenId: `ref-${n}`,
  planId: `plan-${n}`,
  planHash: `hash-${n}`,
  rawToken: { token: { plan_hash: `hash-${n}`, signature: `sig-${n}` } },
});

// regression: #574
test("a plan revision reanchors the previous plan with the token minted for it", async (t) => {
  const backend = await startBackend({
    "POST /iap/trust/reanchor": (body) =>
      body?.planId === "plan-1" && body?.token?.signature === "sig-1"
        ? [201, { trustId: "tr-1", delta: { payload: { from_hash: "hash-1", to_hash: "hash-2" } } }]
        : [404, { message: "Plan not found" }],
  });
  const session = await startHookSession(t, backend);
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  await writeFile(
    path.join(session.dataDir, "runtime.json"),
    JSON.stringify({
      sessions: {
        [session.sessionId]: {
          intentTokenRaw: JSON.stringify(sdkToken(1)),
          plan: { goal: "read", steps: [{ action: "Bash" }] },
          allowedActions: ["bash"],
          expiresAt,
          intentPolicyCompilerVersion: "sdk-csrg-policy-v1",
        },
      },
    })
  );
  await writeFile(
    path.join(session.dataDir, `pending-plan.${session.sessionId}.json`),
    JSON.stringify({
      sessionId: session.sessionId,
      plan: { goal: "read and write", steps: [{ action: "Bash" }, { action: "Write" }] },
      tokenRaw: JSON.stringify(sdkToken(2)),
      allowedActions: ["bash", "write"],
      expiresAt,
      intentPolicyCompilerVersion: "sdk-csrg-policy-v1",
      registeredAt: Date.now(),
    })
  );

  await session.hook({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });

  const reanchors = backend.requests.filter((r) => r.route === "POST /iap/trust/reanchor");
  assert.deepEqual(
    reanchors.map((r) => [r.body.planId, r.body.token]),
    [["plan-1", sdkToken(1).rawToken.token]]
  );
  const runtime = JSON.parse(readFileSync(path.join(session.dataDir, "runtime.json"), "utf8"));
  assert.deepEqual(
    runtime.sessions[session.sessionId].trustOpsLog.map((o) => [o.operation, o.ok, o.trustId]),
    [["ReAnchor", true, "tr-1"]]
  );
});
