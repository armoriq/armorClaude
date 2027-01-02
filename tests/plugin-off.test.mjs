import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOOK_IDLE_MS, pluginStopReason, pluginTurnedOff } from "../scripts/lib/plugin-stop.mjs";
import { savePolicyState } from "../scripts/lib/policy.mjs";
import { startBackend, startHookSession } from "./helpers/hook-session.mjs";

const ID = "armorclaude@armoriq";
const NO_GLOB = {
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "no-glob", description: "" },
  defaults: { decision: "allow", conflictResolution: "deny_overrides" },
  statements: [
    {
      id: "no-glob",
      effect: "forbid",
      principal: { type: "agent", id: "claude-code" },
      action: { type: "tool", eq: "Glob" },
      resource: { type: "workspace", scope: "current" },
      conditions: [],
    },
  ],
};

function settingsTree(root, files) {
  for (const [file, enabled] of Object.entries(files)) {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, JSON.stringify({ enabledPlugins: enabled }));
  }
}

for (const [label, files, off] of [
  ["user settings turn it off", { "user/settings.json": { [ID]: false } }, true],
  [
    "managed settings turn it back on",
    { "user/settings.json": { [ID]: false }, "managed.json": { [ID]: true } },
    false,
  ],
  [
    "a managed drop-in turns it back on",
    {
      "user/settings.json": { [ID]: false },
      "managed.json": { [ID]: false },
      "managed-settings.d/20-team.json": { [ID]: true },
    },
    false,
  ],
  ["only another plugin is off", { "user/settings.json": { "other@armoriq": false } }, false],
]) {
  test(`the plugin counts as off by Claude Code's settings precedence when ${label}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "aq-plugin-off-"));
    settingsTree(root, files);
    const result = await pluginTurnedOff({
      dataDir: path.join(root, "data", "armorclaude-armoriq"),
      cwd: path.join(root, "repo"),
      configDir: path.join(root, "user"),
      managed: path.join(root, "managed.json"),
    });
    assert.equal(result, off);
  });
}

for (const [label, quietMs, dataDirExists, reason] of [
  ["a hook ran a minute ago", 60_000, true, null],
  ["no hook ran for over 30 minutes", HOOK_IDLE_MS + 1, true, /no hook ran for 30 min/],
  ["the data directory was removed", 60_000, false, /data directory was removed/],
]) {
  // regression: #679
  test(`a background process stops only when ${label}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "aq-plugin-stop-"));
    const dataDir = path.join(root, "armorclaude-armoriq");
    if (dataDirExists) mkdirSync(dataDir);
    const now = Date.now();
    const why = pluginStopReason({ dataDir, lastHookAt: now - quietMs, now });
    if (reason) assert.match(why, reason);
    else assert.equal(why, null);
  });
}

test("a session still running the hooks of a plugin turned off in settings keeps enforcing", async (t) => {
  const backend = await startBackend();
  const root = await mkdtemp(path.join(os.tmpdir(), "aq-data-"));
  const dataDir = path.join(root, "armorclaude-armoriq");
  mkdirSync(dataDir);
  const { hook, env } = await startHookSession(t, backend, { CLAUDE_PLUGIN_DATA: dataDir });
  settingsTree(env.HOME, { ".claude/settings.json": { [ID]: false } });
  await savePolicyState(path.join(dataDir, "policy.json"), { version: 1, policy: NO_GLOB });

  const out = await hook({
    hook_event_name: "PreToolUse",
    tool_name: "Glob",
    tool_input: { pattern: "*" },
  });
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(out));
});

// regression: #679
test("a session start under a plugin turned off in settings does not say usage reporting was turned off", async (t) => {
  const backend = await startBackend();
  const root = await mkdtemp(path.join(os.tmpdir(), "aq-data-"));
  const dataDir = path.join(root, "armorclaude-armoriq");
  mkdirSync(dataDir);
  const { hook, env } = await startHookSession(t, backend, { CLAUDE_PLUGIN_DATA: dataDir });
  settingsTree(env.HOME, { ".claude/settings.json": { [ID]: false } });

  const start = await hook({ hook_event_name: "SessionStart" });
  assert.doesNotMatch(JSON.stringify(start ?? {}), /usage reporting is OFF/);
});
