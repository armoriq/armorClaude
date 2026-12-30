import test from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../scripts/lib/common.mjs";
import {
  INTENT_PLAN_ZOD,
  INTENT_PLAN_FORMAT,
  planFromCall,
  planFromIntent,
} from "../scripts/lib/intent-schema.mjs";

const stated = (action, args) =>
  planFromIntent({ goal: "g", steps: [{ action, arguments: args }] }, "claude-code");
const open = { free: null };
const secret = "Authorization: Bearer abcdefghijklmnop";

test("INTENT_PLAN_ZOD rejects empty goal", () => {
  const result = INTENT_PLAN_ZOD.safeParse({
    goal: "",
    steps: [{ action: "Read" }],
  });
  assert.equal(result.success, false);
});

// regression: #571
test("INTENT_PLAN_ZOD rejects a plan of no steps or over 200", () => {
  for (const count of [0, 201]) {
    const steps = Array.from({ length: count }, () => ({ action: "Read" }));
    assert.equal(INTENT_PLAN_ZOD.safeParse({ goal: "test", steps }).success, false);
  }
});

test("INTENT_PLAN_ZOD rejects missing action", () => {
  const result = INTENT_PLAN_ZOD.safeParse({
    goal: "test",
    steps: [{ description: "no action" }],
  });
  assert.equal(result.success, false);
});

for (const [action, args, step] of [
  ["Read", { file_path: "/a" }, { tool: "Read", arguments: { file_path: { lit: "/a" } } }],
  [
    "Bash",
    { command: "ls" },
    { tool: "Bash", arguments: { command: { lit: "ls" }, description: open } },
  ],
  [
    "Agent",
    { prompt: open, description: "find it" },
    { tool: "Agent", arguments: { prompt: open, description: { lit: "find it" } } },
  ],
  [
    "mcp__my_bank__send_money",
    { to: { deferred: "step 1" } },
    { mcp: "my_bank", tool: "send_money", arguments: { to: { deferred: "step 1" } } },
  ],
  [
    "mcp__web__post",
    { path: secret, headers: [secret], note: { free: secret }, from: { deferred: secret } },
    {
      mcp: "web",
      tool: "post",
      arguments: { path: { lit: secret }, headers: open, note: open, from: { deferred: secret } },
    },
  ],
  ["mcp__bank__balance", {}, { mcp: "bank", tool: "balance", arguments: {} }],
  ["EnterPlanMode", {}, { tool: "EnterPlanMode", arguments: {} }],
]) {
  // regression: #571
  test(`a stated ${action} step is planned as the server checks it`, () => {
    assert.deepEqual(JSON.parse(JSON.stringify(stated(action, args))), {
      ok: true,
      plan: { version: "2", goal: "g", steps: [{ mcp: "claude-code", ...step }] },
    });
  });
}

for (const [what, action, args, problem] of [
  ["no arguments", "mcp__bank__balance", undefined, /Step 1 \(balance\) states no arguments/],
  ["{} for a built-in that needs some", "Bash", {}, /Step 1 \(Bash\) states no arguments/],
]) {
  // regression: #571
  test(`a step that states ${what} is refused with how to fix it`, () => {
    const { ok, problems } = stated(action, args);
    assert.equal(ok, false);
    assert.match(problems.join("\n"), problem);
  });
}

// regression: #571
test("the example agents are shown is a plan that registers", () => {
  const example = JSON.parse(INTENT_PLAN_FORMAT.split("\n\n")[0]);
  assert.equal(planFromIntent(INTENT_PLAN_ZOD.parse(example), "claude-code").ok, true);
});

// regression: #571
test("a redacted secret leaves only the marker", () => {
  assert.equal(redactSecrets(`export K=AKIA${"A".repeat(16)}`), "export K=<redacted>");
});

test("a plan made from a call fixes each value, and leaves open what is cut or redacted except a file path", () => {
  const long = "x".repeat(3000);
  const call = {
    file_path: `/${long}`,
    content: long,
    header: secret,
    options: { lit: 1 },
  };
  const { steps } = planFromCall("Write", call, {
    mcpName: "claude-code",
    sanitize: { maxChars: 2000, maxDepth: 4, maxKeys: 50, maxItems: 50 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(steps[0].arguments)), {
    file_path: { lit: call.file_path },
    content: open,
    header: open,
    options: { lit: { lit: 1 } },
  });
});
