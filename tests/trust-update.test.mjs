import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  loadRuntimeState,
  upsertSession,
  appendTrustOp,
  getTrustOps,
  saveRuntimeState,
} from "../scripts/lib/runtime-state.mjs";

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
