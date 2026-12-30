import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { boundPlan, startBackend, startHookSession, waitFor } from "./helpers/hook-session.mjs";

const PLAN_ID = randomUUID();
const LONG = `echo ${"x".repeat(3000)}`;
const PLAN = boundPlan(
  "inspect the repo",
  ["Bash", { command: { lit: "ls" } }],
  ["Bash", { command: { free: null } }],
  ["Skill", { skill: { free: null } }],
  ["Grep", { pattern: { lit: LONG } }]
);

async function plannedSession(t) {
  const backend = await startBackend();
  const session = await startHookSession(t, backend);
  const token = {
    tokenId: "intent-ref",
    planHash: "plan-hash",
    planId: PLAN_ID,
    signature: "sig",
    issuedAt: 1,
    expiresAt: 4_102_444_800,
    policy: {},
    compositeIdentity: "",
    stepProofs: [],
    totalSteps: PLAN.steps.length,
    rawToken: { plan: PLAN, plan_id: PLAN_ID, token: {}, plan_hash: "plan-hash" },
    jwtToken: "eyJhbGciOiJFUzI1NiJ9.e30.sig",
  };
  await writeFile(
    path.join(session.dataDir, "runtime.json"),
    JSON.stringify({
      sessions: { [session.sessionId]: { intentTokenRaw: JSON.stringify(token), plan: PLAN } },
    })
  );
  return { ...session, backend };
}

async function rowsFor(t, calls) {
  const { backend, hook } = await plannedSession(t);
  for (const [tool_name, tool_input, event = "PostToolUse"] of calls) {
    await hook({ hook_event_name: event, tool_name, tool_input, tool_response: { ok: true } });
  }
  await hook({ hook_event_name: "Stop" });
  await waitFor(() => backend.auditRows.length === calls.length, 15_000, "every audit row");
  return backend.auditRows;
}
const indicesFor = async (t, calls) => (await rowsFor(t, calls)).map((row) => row.step_index);

test("a repeated tool is recorded against the next plan step it matches, not the first", async (t) => {
  const steps = await indicesFor(t, [
    ["Bash", { command: "ls" }],
    ["Skill", { skill: "review" }],
    ["Bash", { command: "ls" }],
  ]);
  assert.deepEqual(steps, [0, 2, 1]);
});

// regression: #571
test("a call with other parameters takes the unconstrained step, not the first of its tool", async (t) => {
  const steps = await indicesFor(t, [
    ["Bash", { command: "pwd" }],
    ["Bash", { command: "ls" }],
    ["Skill", { skill: "review" }],
  ]);
  assert.deepEqual(steps, [1, 0, 2]);
});

test("a failed call does not use up its step, so the retry lands on the same step", async (t) => {
  const steps = await indicesFor(t, [
    ["Bash", { command: "ls" }, "PostToolUseFailure"],
    ["Bash", { command: "ls" }],
    ["Bash", { command: "ls" }],
  ]);
  assert.deepEqual(steps, [0, 0, 1]);
});

test("once every matching step is used, a further call falls back to the first match", async (t) => {
  const steps = await indicesFor(t, [
    ["Skill", { skill: "a" }],
    ["Skill", { skill: "b" }],
  ]);
  assert.deepEqual(steps, [2, 2]);
});

// regression: #571
test("a call its planned step would not pass runs and its row names the argument, never the value", async (t) => {
  const rows = await rowsFor(t, [
    ["Skill", { skill: "a" }],
    ["Skill", { skill: "a", args: "secret-value" }, "PostToolUseFailure"],
    ["Grep", { pattern: LONG }],
    ["Grep", { pattern: "other" }],
  ]);
  assert.deepEqual(
    rows.map((row) => row.input.armoriq_plan),
    [
      undefined,
      { reason: "argument_not_in_plan", step: 2, argument: "args" },
      undefined,
      { reason: "argument_mismatch", step: 3, argument: "pattern" },
    ]
  );
});
