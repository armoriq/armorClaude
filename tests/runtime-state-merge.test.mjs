import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  loadRuntimeState,
  saveRuntimeState,
  upsertDiscoveredTool,
  upsertSession,
} from "../scripts/lib/runtime-state.mjs";

const fileIn = () => path.join(mkdtempSync(path.join(tmpdir(), "runtime-merge-")), "runtime.json");
const onDisk = (file) => JSON.parse(readFileSync(file, "utf8"));

// regression: #584
test("two hooks that loaded the same runtime.json both keep their writes", async () => {
  const file = fileIn();
  const seed = await loadRuntimeState(file);
  upsertSession(seed, "s1", { planHash: "p1", intentTokenRaw: "" });
  upsertSession(seed, "s3", { planHash: "p3" });
  await saveRuntimeState(file, seed);

  const hookA = await loadRuntimeState(file);
  const hookB = await loadRuntimeState(file);
  upsertSession(hookA, "s1", { stepIndex: 4 });
  upsertDiscoveredTool(hookA, "mcp__github__create_issue");
  await saveRuntimeState(file, hookA);
  upsertSession(hookB, "s1", { approvalId: "d-1" });
  upsertSession(hookB, "s2", { planHash: "p2" });
  delete hookB.sessions.s3;
  await saveRuntimeState(file, hookB);

  const state = onDisk(file);
  assert.equal(state.sessions.s1.stepIndex, 4);
  assert.equal(state.sessions.s1.approvalId, "d-1");
  assert.equal(state.sessions.s1.planHash, "p1");
  assert.equal(state.sessions.s2.planHash, "p2");
  assert.equal(state.sessions.s3, undefined);
  assert.deepEqual(state.discoveredTools, ["mcp__github__create_issue"]);
});

test("a session another hook removed comes back whole when this copy changed it", async () => {
  const file = fileIn();
  const seed = await loadRuntimeState(file);
  upsertSession(seed, "s1", { planHash: "p1", intentTokenRaw: "" });
  await saveRuntimeState(file, seed);

  const stale = await loadRuntimeState(file);
  const pruner = await loadRuntimeState(file);
  delete pruner.sessions.s1;
  await saveRuntimeState(file, pruner);
  upsertSession(stale, "s1", { stepIndex: 2 });
  await saveRuntimeState(file, stale);

  assert.equal(onDisk(file).sessions.s1.planHash, "p1");
  assert.equal(onDisk(file).sessions.s1.stepIndex, 2);
});
