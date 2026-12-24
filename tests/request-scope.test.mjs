import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { csrgToken, startHookSession, waitFor } from "./helpers/hook-session.mjs";

const { startStandIn } = createRequire(import.meta.url)("@armoriq/sdk/plugin/testing");
const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const BUNDLE = {
  orgId: "org-test",
  agents: [
    {
      agentId: "agent-claude-code",
      name: "claude-code",
      inactive: false,
      policy: {
        policyId: "policy-1",
        name: "args-and-holds",
        policyHash: null,
        document: JSON.parse(
          readFileSync(new URL("./fixtures/v2-agent-policy.json", import.meta.url), "utf8")
        ),
      },
      tools: [],
      members: [],
    },
  ],
};
const EVERY_CALL = [
  "policyBundle",
  "profilesActive",
  "mint",
  "check",
  "reanchor",
  "revoke",
  "audit",
  "telemetryLease",
  "traces",
];

function answerEveryCall(standIn, planId) {
  const ok = (body) => () => ({ status: 200, body });
  standIn.answer("policyBundle", ok(BUNDLE));
  standIn.answer("profilesActive", ok({ version: 1, policy: null, enforcementMode: "enforce" }));
  standIn.answer("mint", () => {
    const [status, body] = csrgToken(planId, "jwt-session");
    return { status, body };
  });
  standIn.answer(
    "check",
    ok({
      allowed: false,
      enforcementAction: "hold",
      reason: "hold:Write#0",
      approval: { delegationId: "deleg-1" },
    })
  );
  standIn.answer("reanchor", ok({ trustId: "trust-1", delta: "d", plan_hash: "h2" }));
  standIn.answer("revoke", ok({ trustId: "trust-2", delta: "d" }));
  standIn.answer("audit", (r) => ({
    status: 200,
    body: { written: r.body.rows.length, failures: [] },
  }));
  standIn.answer(
    "telemetryLease",
    ok({
      captureMode: "metadata",
      revision: 1,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
  );
  standIn.answer("traces", () => ({ status: 200 }));
}

test("a session sends every ArmorIQ call only to the configured ArmorIQ origin, from every process, through the SDK", async (t) => {
  const connectLog = path.join(await mkdtemp(path.join(os.tmpdir(), "aq-connects-")), "log.jsonl");
  const standIn = await startStandIn();
  answerEveryCall(standIn, randomUUID());
  const { hook, dataDir, sessionId, tokenReady } = await startHookSession(t, standIn, {
    ARMORIQ_CONNECT_LOG: connectLog,
  });
  const routes = () => new Set(standIn.requests.map((r) => r.route));
  const bash = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };

  await hook({ hook_event_name: "SessionStart", source: "startup" });
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "list the files" });
  await hook(bash);
  await tokenReady();
  await hook({ ...bash, hook_event_name: "PostToolUse", tool_response: { stdout: "a" } });
  await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: "/workspace/secrets/a.txt", content: "hi" },
  });
  const revised = {
    goal: "list and read",
    steps: [
      { action: "Bash", mcp: "claude-code" },
      { action: "Read", mcp: "claude-code" },
    ],
  };
  writeFileSync(
    path.join(dataDir, `pending-plan.${sessionId}.json`),
    JSON.stringify({ sessionId, plan: revised, tokenRaw: "", allowedActions: ["bash", "read"] })
  );
  await hook(bash);
  await waitFor(() => routes().has("reanchor"), 15_000, "the re-anchor");
  await hook({ hook_event_name: "Stop", stop_hook_active: false });
  await hook({ hook_event_name: "SessionEnd", reason: "other" });
  await waitFor(() => EVERY_CALL.every((route) => routes().has(route)), 20_000, "every call").catch(
    () => {}
  );

  const offRoute = standIn.requests.filter((r) => !r.route || !r.headers["x-armoriq-transport"]);
  assert.deepEqual(
    offRoute.map((r) => `${r.method} ${r.path}`),
    [],
    "a request off ROUTES or without the SDK marker"
  );
  const port = Number(new URL(standIn.url).port);
  const connects = readFileSync(connectLog, "utf8").trim().split("\n").map(JSON.parse);
  const stray = connects.filter(
    (c) => !c.path && !(LOOPBACK.has(c.host) && Number(c.port) === port)
  );
  assert.deepEqual(stray, [], "a connection to something other than the ArmorIQ origin");
  const processes = new Set(connects.filter((c) => !c.path).map((c) => c.pid));
  assert.ok(processes.size >= 2, `requests came from ${processes.size} process(es)`);
  assert.deepEqual(
    EVERY_CALL.filter((route) => !routes().has(route)),
    [],
    "a call the session never made"
  );
});
