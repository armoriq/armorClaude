import test from "node:test";
import assert from "node:assert/strict";
import { startBackend, startHookSession } from "./helpers/hook-session.mjs";

test("the intent token request carries the Claude session id as its context", async (t) => {
  const backend = await startBackend();
  const { sessionId, hook, tokenReady } = await startHookSession(t, backend);
  await hook({ hook_event_name: "SessionStart", source: "startup" });
  await hook({ hook_event_name: "UserPromptSubmit", prompt: "list the files" });
  await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  await tokenReady();
  const requests = backend.requests.filter((r) => r.route === "POST /v1/tokens");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.context_id, sessionId);
});
