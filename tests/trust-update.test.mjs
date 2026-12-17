import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  reanchorViaSdk,
  revokeViaSdk,
  delegateSubtreeViaSdk,
} from "../scripts/lib/iap-service.mjs";
import {
  loadRuntimeState,
  upsertSession,
  appendTrustOp,
  getTrustOps,
  saveRuntimeState,
} from "../scripts/lib/runtime-state.mjs";
import { API_KEY, startBackend } from "./helpers/hook-session.mjs";

function mockClient({ revoke, delegateSubtree } = {}) {
  return {
    revoke: revoke || (async () => ({ trustId: "tr_revoke_default" })),
    delegateSubtree:
      delegateSubtree ||
      (async () => ({
        trustId: "tr_delegate_default",
        delegationId: "dl_default",
        inclusionProof: [{ position: "L", sibling_hash: "ab" }],
        subtreeRoot: "sr_default",
      })),
  };
}

const baseConfig = { apiKey: API_KEY, useSdkIntent: true };

const planOneToken = {
  tokenId: "ref-1",
  planId: "plan-1",
  rawToken: { token: { plan_hash: "hash-1", signature: "sig-1" } },
};

async function trustBackend(t, reply) {
  const backend = await startBackend({ "POST /iap/trust/reanchor": reply });
  t.after(() => backend.close());
  return {
    backend,
    config: { ...baseConfig, backendEndpoint: backend.url, timeoutMs: 8000 },
  };
}

// regression: #574
test("reanchorViaSdk posts the plan's signed token, plan id, new plan and reason", async (t) => {
  const { backend, config } = await trustBackend(t, () => [
    201,
    { trustId: "tr_42", delta: { payload: { from_hash: "AAA", to_hash: "BBB" } } },
  ]);
  const result = await reanchorViaSdk({
    config,
    intentToken: planOneToken,
    updatedPlan: { goal: "g", steps: [{ action: "x" }] },
    reason: "plan grew",
  });
  assert.deepEqual(result, { ok: true, trustId: "tr_42", fromHash: "AAA", toHash: "BBB" });
  assert.deepEqual(
    backend.requests.map((r) => [r.route, r.authed, r.body]),
    [
      [
        "POST /iap/trust/reanchor",
        true,
        {
          token: { plan_hash: "hash-1", signature: "sig-1" },
          newPlan: { goal: "g", steps: [{ action: "x" }] },
          reason: "plan grew",
          planId: "plan-1",
        },
      ],
    ]
  );
});

// regression: #574
test("reanchorViaSdk reports the backend's refusal with its status", async (t) => {
  const { config } = await trustBackend(t, () => [404, { message: "Plan not found" }]);
  const result = await reanchorViaSdk({
    config,
    intentToken: planOneToken,
    updatedPlan: { steps: [] },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 404);
  assert.equal(result.error, "Plan not found");
});

// regression: #574
test("reanchorViaSdk sends nothing when the stored token has no signed token", async (t) => {
  const { backend, config } = await trustBackend(t, () => [201, {}]);
  const result = await reanchorViaSdk({
    config,
    intentToken: { tokenId: "ref-1", planId: "plan-1", rawToken: { token: {} } },
    updatedPlan: { steps: [] },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /no signed intent token/);
  assert.equal(backend.requests.length, 0);
});

test("reanchorViaSdk fails fast when SDK is disabled (no apiKey)", async () => {
  const result = await reanchorViaSdk({
    config: { useSdkIntent: true },
    intentToken: {},
    updatedPlan: { steps: [] },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "sdk-disabled");
});

test("reanchorViaSdk validates required args", async () => {
  const a = await reanchorViaSdk({ config: baseConfig });
  assert.equal(a.ok, false);
  const b = await reanchorViaSdk({ config: baseConfig, intentToken: {} });
  assert.equal(b.ok, false);
});

test("revokeViaSdk forwards full intent token + reason + cascade to client.revoke", async () => {
  let captured = null;
  const client = mockClient({
    revoke: async (token, reason, opts) => {
      captured = { token, reason, opts };
      return { trustId: "tr_revoke_99", cascadedRevocations: ["child_1"] };
    },
  });
  const result = await revokeViaSdk({
    getClient: () => client,
    config: baseConfig,
    intentToken: planOneToken,
    reason: "stop",
    cascade: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.trustId, "tr_revoke_99");
  assert.deepEqual(result.cascadedRevocations, ["child_1"]);
  assert.equal(captured?.reason, "stop");
  assert.equal(captured?.opts?.cascade, true);
});

// regression: #574
test("revokeViaSdk sends nothing without the plan's signed token", async () => {
  const calls = [];
  const client = mockClient({
    revoke: async (token) => {
      calls.push(token);
      return { trustId: "tr_via_id" };
    },
  });
  const result = await revokeViaSdk({
    getClient: () => client,
    config: baseConfig,
    intentToken: { tokenId: "ref-1", planId: "plan-1", rawToken: { token: {} } },
    reason: "operator",
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /no signed intent token/);
  assert.equal(calls.length, 0);
});

test("revokeViaSdk swallows SDK errors and reports", async () => {
  const client = mockClient({
    revoke: async () => {
      throw new Error("backend 500");
    },
  });
  const result = await revokeViaSdk({
    getClient: () => client,
    config: baseConfig,
    intentToken: planOneToken,
    reason: "x",
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /backend 500/);
});

test("delegateSubtreeViaSdk forwards subtreePath + delegate key", async () => {
  let captured = null;
  const client = mockClient({
    delegateSubtree: async (token, opts) => {
      captured = { token, opts };
      return {
        trustId: "tr_d_1",
        delegationId: "dl_1",
        inclusionProof: [
          { position: "R", sibling_hash: "cd" },
          { position: "L", sibling_hash: "ef" },
        ],
        subtreeRoot: "sr_xyz",
        delegatedToken: { tokenId: "child" },
      };
    },
  });
  const result = await delegateSubtreeViaSdk({
    getClient: () => client,
    config: baseConfig,
    intentToken: { tokenId: "parent" },
    opts: { delegatePublicKey: "bobpk", subtreePath: "/steps/[1]", validitySeconds: 600 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.trustId, "tr_d_1");
  assert.equal(result.delegationId, "dl_1");
  assert.equal(captured?.opts?.subtreePath, "/steps/[1]");
  assert.equal(captured?.opts?.delegatePublicKey, "bobpk");
  assert.equal(Array.isArray(result.inclusionProof) ? result.inclusionProof.length : 0, 2);
});

test("delegateSubtreeViaSdk validates required args", async () => {
  const r = await delegateSubtreeViaSdk({
    getClient: () => mockClient(),
    config: baseConfig,
    intentToken: { tokenId: "p" },
  });
  assert.equal(r.ok, false);
});

test("appendTrustOp persists ordered audit entries on the session", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorclaude-trustop-"));
  const runtimeFile = path.join(tmp, "runtime.json");
  const state = await loadRuntimeState(runtimeFile);
  upsertSession(state, "s1", { intentTokenRaw: "raw" });

  appendTrustOp(state, "s1", { operation: "ReAnchor", trustId: "t1", fromHash: "a", toHash: "b" });
  appendTrustOp(state, "s1", { operation: "Revoke", trustId: "t2", reason: "stop", ok: true });
  appendTrustOp(state, "s1", { operation: "Delegate", trustId: "t3", ok: false });

  const ops = getTrustOps(state, "s1");
  assert.equal(ops.length, 3);
  assert.deepEqual(
    ops.map((o) => o.operation),
    ["ReAnchor", "Revoke", "Delegate"]
  );
  assert.equal(ops[0].fromHash, "a");
  assert.equal(ops[2].ok, false);

  await saveRuntimeState(runtimeFile, state);
  const reread = await loadRuntimeState(runtimeFile);
  assert.equal(getTrustOps(reread, "s1").length, 3);
});

test("appendTrustOp tolerates missing session and missing op", () => {
  const state = { sessions: {} };
  appendTrustOp(state, "missing", { operation: "Revoke" });
  appendTrustOp(state, "", { operation: "Revoke" });
  appendTrustOp(state, "x", null);
  assert.equal(getTrustOps(state, "missing").length, 0);
});
