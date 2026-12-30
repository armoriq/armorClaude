import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fitAuditRow } from "../scripts/lib/audit-wal.mjs";
import { rememberWouldBe } from "../scripts/lib/org-mode.mjs";
import { boundPlan, startBackend, startHookSession, waitFor } from "./helpers/hook-session.mjs";

const WAL_LINE_CAP = 4000;
const PLAN_ID = randomUUID();
const PLAN = boundPlan("inspect the repo", ["Read"], ["Bash"], ["Write"]);

function sdkIntentToken() {
  const jwtToken = `eyJhbGciOiJFUzI1NiJ9.${"a".repeat(24_000)}.sig`;
  return {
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
    jwtToken,
  };
}

async function startSession(t, env) {
  const backend = await startBackend();
  const session = await startHookSession(t, backend, env);
  await writeFile(
    path.join(session.dataDir, "runtime.json"),
    JSON.stringify({
      sessions: {
        [session.sessionId]: { intentTokenRaw: JSON.stringify(sdkIntentToken()), plan: PLAN },
      },
    })
  );
  return { ...session, backend };
}

test("PostToolUse rows link the plan by id instead of carrying the intent token, so every step ships (#295)", async (t) => {
  const { backend, sessionId, hook } = await startSession(t);
  const token = sdkIntentToken();
  assert.ok(JSON.stringify(token).length > 24_000);

  for (const [tool_name, tool_input] of [
    ["Read", { file_path: "package.json" }],
    ["Bash", { command: "ls" }],
    ["Write", { file_path: "notes.txt", content: "hi" }],
  ]) {
    await hook({
      hook_event_name: "PostToolUse",
      tool_name,
      tool_input,
      tool_response: { ok: true },
    });
  }

  await waitFor(() => backend.auditRows.length === 3, 15_000, "three audit rows at the backend");
  assert.deepEqual(
    backend.auditRows.map((r) => [r.tool, r.step_index]),
    [
      ["Read", 0],
      ["Bash", 1],
      ["Write", 2],
    ]
  );
  for (const row of backend.auditRows) {
    assert.equal(row.plan_id, PLAN_ID);
    assert.equal(row.token, undefined);
    assert.equal(row.session_id, sessionId);
    assert.equal(row.user_id, "user-login");
    assert.equal(row.status, "success");
  }
});

test("a row over the WAL cap ships with its larger field cut down and marked with the original size (#295)", async (t) => {
  const { backend, hook } = await startSession(t);
  const big = "x".repeat(2000);

  await hook({
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "cat big.log" },
    tool_response: { stdout: big, stderr: big },
  });
  await hook({
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: "a.txt", content: big, extra: big },
    tool_response: { filePath: "a.txt", content: big },
  });

  await waitFor(() => backend.auditRows.length === 2, 15_000, "two audit rows at the backend");
  const [bash, write] = backend.auditRows;
  for (const row of backend.auditRows) {
    assert.equal(row.plan_id, PLAN_ID);
    assert.ok(Buffer.byteLength(JSON.stringify(row)) <= WAL_LINE_CAP, row.tool);
  }
  assert.equal(bash.input.command, "cat big.log");
  assert.equal(bash.output.truncated, true);
  assert.ok(bash.output.originalBytes > 4000);
  assert.ok(bash.output.preview.startsWith('{"stdout":"xxx'));
  assert.equal(write.input.truncated, true);
  assert.ok(write.input.originalBytes > 4000);
  assert.deepEqual(write.input.armoriq_plan, {
    reason: "argument_not_in_plan",
    step: 2,
    argument: "content",
  });
  assert.deepEqual(write.output, { filePath: "a.txt", content: big });
});

// regression: #571
test("a call that uses the plugin's own field names, or a long argument name, still leaves its row", async (t) => {
  const { backend, hook } = await startSession(t);
  const x = "x".repeat(2000);
  const big = { a: x, b: x, c: x };

  for (const [tool_input, tool_response] of [
    [{ armoriq_policy: big }, {}],
    [{ file_path: "a.txt" }, { armoriq_plan: big }],
    [{ [x + x + x]: "x" }, {}],
  ]) {
    await hook({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input, tool_response });
  }

  await waitFor(() => backend.auditRows.length === 3, 15_000, "three audit rows at the backend");
  const [named, output, long] = backend.auditRows;
  assert.deepEqual([named.input.truncated, output.output.truncated], [true, true]);
  assert.equal(long.input.armoriq_plan.reason, "argument_not_in_plan");
});

// regression: #307
test("a failed call with a long error leaves its row, with the error cut", async (t) => {
  const { backend, hook } = await startSession(t);
  const call = { tool_name: "Bash", tool_input: { command: "make" } };
  await hook({ hook_event_name: "PostToolUseFailure", ...call, error: "é".repeat(10_000) });
  await waitFor(() => backend.auditRows.length === 1, 15_000, "the failed row at the backend");
  const [row] = backend.auditRows;
  assert.match(row.error_message, /^é{1000,} \[cut, 20000 bytes\]$/);
  assert.deepEqual([row.status, row.input.command], ["failed", "make"]);
});

test("a long reason from Monitor is cut by its bytes", () => {
  const row = fitAuditRow({
    tool: "Bash",
    input: { a: "x".repeat(900) },
    would_be_reason: "é".repeat(1000),
    error_message: "é".repeat(800),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(row)) <= WAL_LINE_CAP);
  assert.match(row.would_be_reason, / \[cut, 2000 bytes\]$/);
});

test("a cut never leaves half of an emoji", () => {
  for (const start of ["", "x", "xx", "xxx"]) {
    const row = fitAuditRow({ tool: "Bash", error_message: start + "😀".repeat(2000) });
    assert.ok(row.error_message.isWellFormed(), JSON.stringify(row.error_message.slice(-30)));
  }
});

test("a shortened argument name or Monitor reason never ends on half of an emoji", async (t) => {
  const { backend, dataDir, sessionId, hook } = await startSession(t, { ARMORIQ_ORG_MODE: "" });
  await writeFile(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: "shadow" }));
  const long = `x${"😀".repeat(600)}`;
  const call = { tool_name: "Bash", tool_use_id: "toolu-1", tool_input: { [long]: "x" } };
  await rememberWouldBe(
    dataDir,
    { session_id: sessionId, ...call },
    { action: "block", reason: long }
  );
  await hook({ hook_event_name: "PostToolUse", ...call, tool_response: {} });
  await waitFor(() => backend.auditRows.length === 1, 15_000, "the audit row at the backend");
  const [{ input, would_be_reason }] = backend.auditRows;
  for (const text of [input.armoriq_plan.argument, would_be_reason])
    assert.ok(text.length > 100 && text.isWellFormed() && text.endsWith("\ufffd"));
});

test("a policy record too long for the row is dropped, and the row stays", () => {
  const record = (length) => ({ source: "org", shadow: ["x".repeat(length)] });
  const kept = (length) =>
    fitAuditRow({ tool: "Bash", input: { a: "x".repeat(9000), armoriq_policy: record(length) } });
  assert.deepEqual(kept(1000).input.armoriq_policy, record(1000));
  assert.deepEqual(
    [kept(5000).input.truncated, kept(5000).input.armoriq_policy],
    [true, undefined]
  );
});

test("a call's own argument is never taken for the plugin's record, and the record survives a cut", async (t) => {
  const { backend, hook } = await startSession(t);
  const post = (tool_input) =>
    hook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input, tool_response: {} });
  const odd = "\u0001".repeat(200);
  await post({ armoriq_plan: "mine", "arg:armoriq_policy": "mine" });
  await post({ [odd]: "x", big: "x".repeat(9000), more: "x".repeat(9000) });
  await waitFor(() => backend.auditRows.length === 2, 15_000, "two audit rows at the backend");
  const [own, cut] = backend.auditRows;
  assert.deepEqual(
    [own.input["arg:armoriq_plan"], own.input["arg:arg:armoriq_policy"]],
    ["mine", "mine"]
  );
  assert.equal(own.input.armoriq_plan.reason, "argument_not_in_plan");
  assert.deepEqual(
    [cut.input.truncated, cut.input.armoriq_plan.argument],
    [true, odd.slice(0, 128)]
  );
});

test("a row that cannot fit the WAL cap is logged to daemon.log instead of vanishing (#295)", async (t) => {
  const { backend, dataDir, hook } = await startSession(t);

  await hook({
    hook_event_name: "PostToolUse",
    tool_name: `mcp__a__${"b".repeat(4000)}`,
    tool_input: {},
    tool_response: {},
  });
  await hook({
    hook_event_name: "PostToolUse",
    tool_name: "Read",
    tool_input: { file_path: "package.json" },
    tool_response: { ok: true },
  });

  await waitFor(() => backend.auditRows.length === 1, 15_000, "the Read row at the backend");
  assert.equal(backend.auditRows[0].tool, "Read");
  const log = readFileSync(path.join(dataDir, "daemon.log"), "utf8");
  assert.match(
    log,
    /audit row rejected: mcp__a__b+ row is \d+ bytes after truncation, cap is 4000/
  );
});
