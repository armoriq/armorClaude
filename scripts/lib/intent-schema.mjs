import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isPlainObject, normalizeToolName, redactSecrets, sanitizeParams } from "./common.mjs";
import { plugin } from "./edge.mjs";
import { callOf, toolPair } from "./tool-registry.mjs";

export const PLAN_STEP_SCHEMA = z.object({
  action: z
    .string()
    .trim()
    .min(1)
    .describe("Tool name exactly as you call it (e.g. Read, Bash, mcp__server__tool)"),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Required. Every argument the call will pass, by name: its exact value, {"free": null} or {"deferred": "step 1"}'
    ),
});

export const INTENT_PLAN_ZOD = z.object({
  goal: z.string().min(1).describe("One-line summary of what the plan accomplishes"),
  steps: z
    .array(PLAN_STEP_SCHEMA)
    .min(1)
    .max(200)
    .describe("Ordered list of tool calls the agent intends to make"),
});

export const INTENT_PLAN_FORMAT = `{
  "goal": "Rename the retry option in the README",
  "steps": [
    {"action": "Grep", "arguments": {"pattern": "retry", "path": "/repo/README.md"}},
    {"action": "Edit", "arguments": {
      "file_path": "/repo/README.md",
      "old_string": {"deferred": "step 1"},
      "new_string": {"free": null}
    }}
  ]
}

Name every argument each call will pass. Give its exact value when you know it, {"free": null} for text you will write later, or {"deferred": "step 1"} for a value an earlier step returns. A file path is always the exact value: leave out a step whose file you do not know yet, and register the plan again once you do. Use {} only for a tool that takes no arguments.`;

const NEEDS_ARGUMENTS = new Set([
  "bash",
  "powershell",
  "read",
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "grep",
  "glob",
  "webfetch",
  "websearch",
  "agent",
  "task",
  "skill",
]);
const HAS_DESCRIPTION = new Set(["bash", "powershell", "agent", "task"]);

const isDeferred = (value) =>
  isPlainObject(value) && "deferred" in value && Object.keys(value).length === 1;

// The plan is signed and sent, so a value that holds a secret is left open. A file path has to stay exact.
function withoutSecrets(stated) {
  const clean = redactSecrets(stated);
  const kept = ([name, value]) =>
    isDeferred(value) ||
    plugin().FILE_PATH_ARGUMENTS.has(name) ||
    isDeepStrictEqual(clean[name], value);
  return Object.fromEntries(
    Object.entries(stated).map((entry) => (kept(entry) ? entry : [entry[0], { free: null }]))
  );
}

function statedStep({ action, arguments: stated }, mcpName) {
  const pair = toolPair(action, mcpName);
  const builtIn = pair.mcp === mcpName ? normalizeToolName(pair.tool) : "";
  if (!stated || (NEEDS_ARGUMENTS.has(builtIn) && !Object.keys(stated).length)) return pair;
  return {
    ...pair,
    arguments: withoutSecrets(
      HAS_DESCRIPTION.has(builtIn) ? { description: { free: null }, ...stated } : stated
    ),
  };
}

/** The signed plan for what the agent stated, or the problems it has to fix first. */
export function planFromIntent({ goal, steps }, mcpName) {
  return plugin().planFromStated(
    goal,
    steps.map((step) => statedStep(step, mcpName))
  );
}

/** A one-step plan of a call nobody planned, with what the plugin cuts or redacts left open. None for a name too long to sign. */
export function planFromCall(toolName, toolInput, { goal, mcpName, sanitize }) {
  const call = callOf(toolName, toolInput, mcpName);
  const kept = redactSecrets(sanitizeParams(call.arguments, sanitize));
  const bound = Object.entries(call.arguments).map(([name, value]) => [
    name,
    plugin().FILE_PATH_ARGUMENTS.has(name) || isDeepStrictEqual(kept[name], value)
      ? { lit: value }
      : { free: null },
  ]);
  return plugin().planFromStated(goal || toolName, [
    { ...call, arguments: Object.fromEntries(bound) },
  ]).plan;
}
