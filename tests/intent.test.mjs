import test from "node:test";
import assert from "node:assert/strict";
import { checkIntentTokenPlan } from "../scripts/lib/intent.mjs";

test("checkIntentTokenPlan detects intent drift", () => {
  const token = {
    plan: { steps: [{ action: "Read" }, { action: "Write" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Bash",
    toolParams: {},
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /intent drift/i);
});

test("checkIntentTokenPlan allows tool in plan", () => {
  const token = {
    plan: { steps: [{ action: "Read" }, { action: "Write" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Read",
    toolParams: {},
  });
  assert.equal(result.matched, true);
  assert.equal(result.blockReason, undefined);
});

test("checkIntentTokenPlan detects expired token", () => {
  const token = {
    plan: { steps: [{ action: "Read" }] },
    expiresAt: Math.floor(Date.now() / 1000) - 100,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Read",
    toolParams: {},
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /expired/i);
});

test("checkIntentTokenPlan: parameter mismatch is advisory by default (Phase 3 hardening)", () => {
  const token = {
    plan: {
      steps: [{ action: "Write", arguments: { file_path: "allowed.txt" } }],
    },
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Write",
    toolParams: { file_path: "forbidden.txt" },
  });
  assert.equal(result.matched, true);
  assert.equal(result.blockReason, undefined);
});

test("checkToolAgainstPlan with strict=true blocks param mismatch (opt-in)", async () => {
  const { checkToolAgainstPlan } = await import("../scripts/lib/intent.mjs");
  const plan = {
    steps: [{ action: "Bash", arguments: { command: "npm test" } }],
  };
  const lax = checkToolAgainstPlan({ plan, toolName: "Bash", toolInput: { command: "rm -rf /" } });
  assert.equal(lax.allowed, true, "default lax mode allows mismatched params");
  const strict = checkToolAgainstPlan({
    plan,
    toolName: "Bash",
    toolInput: { command: "rm -rf /" },
    strict: true,
  });
  assert.equal(strict.allowed, false, "strict=true blocks mismatched params");
  assert.match(strict.reason, /parameters not allowed/i);
});

test("checkToolAgainstPlan still blocks tool-name drift even when permissive", async () => {
  const { checkToolAgainstPlan } = await import("../scripts/lib/intent.mjs");
  const plan = { steps: [{ action: "Read" }] };
  const r = checkToolAgainstPlan({ plan, toolName: "Bash", toolInput: { command: "x" } });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /tool not in plan/i);
});
