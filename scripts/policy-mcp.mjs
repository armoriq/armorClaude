import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import path from "node:path";
import { z } from "zod";
import { loadConfig } from "./lib/config.mjs";
import { ensurePrivateDir, writeJson } from "./lib/fs-store.mjs";
import { turnTrigger } from "./lib/keeper-session.mjs";
import { delegateSession, reanchorSession, revokeSession } from "./lib/trust-ops.mjs";
import {
  loadRuntimeState,
  appendTrustOp,
  saveRuntimeState,
  getActiveSessionId,
} from "./lib/runtime-state.mjs";
import {
  INTENT_PLAN_FORMAT,
  INTENT_PLAN_ZOD,
  PLAN_STEP_SCHEMA,
  planFromIntent,
} from "./lib/intent-schema.mjs";
import { loadPolicyState } from "./lib/policy.mjs";

function toTextResult(text, extra = {}) {
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      message: text,
      ...extra,
    },
  };
}

// MCP clients, Claude included, sometimes send plan arguments as JSON-encoded
// strings instead of objects.
function coercePlanArgs(args) {
  if (!args || typeof args !== "object") {
    return args;
  }
  // If caller wrapped the entire plan in a `plan` field (string or object),
  // unwrap it.
  if (args.plan !== undefined) {
    let unwrapped = args.plan;
    if (typeof unwrapped === "string") {
      try {
        unwrapped = JSON.parse(unwrapped);
      } catch {
        /* fall through */
      }
    }
    if (unwrapped && typeof unwrapped === "object") {
      args = { ...unwrapped, ...args };
      delete args.plan;
    }
  }
  // Coerce stringified arrays/objects on known fields.
  if (typeof args.steps === "string") {
    try {
      args = { ...args, steps: JSON.parse(args.steps) };
    } catch {
      /* leave as-is */
    }
  }
  return args;
}

/** The version 2 plan for a tool's arguments, or the answer that says how to fix them. */
function readPlan(args, config) {
  const parsed = INTENT_PLAN_ZOD.safeParse(args);
  const stated = parsed.success
    ? planFromIntent(parsed.data, config.mcpName)
    : { problems: [z.prettifyError(parsed.error)] };
  return stated.ok
    ? { plan: stated.plan }
    : {
        rejected: toTextResult(
          `Plan rejected, nothing was registered.\n${stated.problems.join("\n")}\n\nFormat:\n${INTENT_PLAN_FORMAT}`
        ),
      };
}

async function loadStateAndConfig() {
  const config = loadConfig();
  const state = await loadPolicyState(config.policyFile);
  return { config, state };
}

async function run() {
  await ensurePrivateDir(loadConfig().dataDir);
  const server = new McpServer({
    name: "armorclaude-policy",
    version: "0.1.0",
  });

  server.registerTool(
    "policy_read",
    {
      title: "Policy Read",
      description: "Read current ArmorClaude policy state",
      inputSchema: {
        id: z.string().optional(),
      },
    },
    async (args) => {
      const { state } = await loadStateAndConfig();
      if (typeof args.id === "string" && args.id.trim()) {
        const statement = state.policy.statements.find((entry) => entry.id === args.id.trim());
        if (!statement) {
          return toTextResult(`Policy statement not found: ${args.id}`);
        }
        return toTextResult(JSON.stringify(statement, null, 2), { statement });
      }
      return toTextResult(JSON.stringify(state, null, 2), {
        version: state.version,
        policy: state.policy,
      });
    }
  );

  server.registerTool(
    "register_intent_plan",
    {
      title: "Register Intent Plan",
      description:
        "Declare the tools you intend to use for this task. " +
        "Required by ArmorClaude before any other tool call. " +
        "Without a registered plan, all tool calls will be blocked. Example:\n" +
        INTENT_PLAN_FORMAT,
      // Accept the canonical {goal, steps} shape AND the string-serialized
      // variants Claude sometimes emits (steps as a JSON string, or the
      // whole plan wrapped in a `plan` field). The handler below coerces
      // them to the canonical shape before validating with INTENT_PLAN_ZOD.
      inputSchema: {
        goal: z
          .string()
          .min(1)
          .optional()
          .describe("One-line summary of what the plan accomplishes"),
        steps: z
          .union([z.array(PLAN_STEP_SCHEMA).min(1), z.string().min(1)])
          .optional()
          .describe("Ordered list of tool calls (array, or JSON-stringified array)"),
        plan: z
          .union([INTENT_PLAN_ZOD, z.string().min(1)])
          .optional()
          .describe("Alternative: pass the whole plan as an object or JSON string"),
      },
    },
    async (args) => {
      // Claude sometimes serializes complex tool arguments as JSON strings
      // (e.g. steps: "[{...}]" instead of steps: [{...}]). Tolerate both.
      const config = loadConfig();
      const { plan, rejected } = readPlan(coercePlanArgs(args), config);
      if (rejected) return rejected;

      // Resolve the ACTIVE Claude Code session id. Claude Code does not expose
      // session_id to MCP servers (no env var, no .mcp.json interpolation), so
      // read the pointer the engine stamps into runtime.json on every hook.
      // Honor CLAUDE_CODE_SESSION_ID first in case a future Claude Code sets it.
      let sessionId = process.env.CLAUDE_CODE_SESSION_ID || "";
      let trigger;
      try {
        const runtimeState = await loadRuntimeState(config.runtimeFile);
        sessionId ||= getActiveSessionId(runtimeState);
        trigger = turnTrigger(runtimeState.sessions[sessionId]);
      } catch {
        /* runtime file unreadable: fall back to the session-less pending file */
      }

      // The daemon's keeper signs the plan in the background; the next tool call hands it over.
      const pendingFile = sessionId ? `pending-plan.${sessionId}.json` : "pending-plan.json";
      const pendingPath = path.join(config.dataDir, pendingFile);
      await writeJson(pendingPath, {
        sessionId: sessionId || undefined,
        plan,
        trigger,
        registeredAt: Date.now(),
      });

      const tokenInfo = config.apiKey
        ? "ArmorIQ signs it in the background."
        : "No ArmorIQ backend is configured, so the plan is stored locally.";

      return toTextResult(`Intent registered: ${plan.steps.length} steps. ${tokenInfo}`, {
        steps: plan.steps.length,
        goal: plan.goal,
      });
    }
  );

  // This long-lived stdio process is separate from the hook handlers, so it
  // re-reads the runtime file on every call to avoid stale session state.

  async function resolveActiveSession() {
    const config = loadConfig();
    const runtimeState = await loadRuntimeState(config.runtimeFile);
    const sessions = runtimeState.sessions || {};

    // Claude Code does not expose session_id to MCP servers. Without the
    // active-session pointer, concurrent windows would route trust ops against
    // the most recently updated window's token instead of this one.
    const activeSid = process.env.CLAUDE_CODE_SESSION_ID || getActiveSessionId(runtimeState);
    if (activeSid && sessions[activeSid]) {
      return {
        config,
        runtimeState,
        sessionId: activeSid,
        session: sessions[activeSid],
      };
    }

    // Fallback: pick the most-recently-updated session. Only reached when
    // the env var is missing (single-window dev) or points at a session
    // that's been GC'd from runtime.json.
    let chosen = null;
    let chosenId = null;
    for (const [sid, s] of Object.entries(sessions)) {
      if (!chosen || (s.updatedAt || 0) > (chosen.updatedAt || 0)) {
        chosen = s;
        chosenId = sid;
      }
    }
    return { config, runtimeState, sessionId: chosenId, session: chosen };
  }

  server.registerTool(
    "trust_revoke",
    {
      title: "Revoke active intent token (Trust Update)",
      description:
        "Sign and broadcast a revocation delta for the currently active " +
        "intent token. Within Δ (paper-measured ~55 ms) every PEP in the " +
        'fleet refuses the token. Use when the user says "stop" or when ' +
        "the plan has gone wrong.",
      inputSchema: {
        reason: z.string().min(1).describe("Why this revocation is happening"),
        cascade: z
          .boolean()
          .optional()
          .describe("If true, also revoke any subtree-delegated child tokens"),
      },
    },
    async (args) => {
      const { config, runtimeState, sessionId, session } = await resolveActiveSession();
      if (!session) {
        return toTextResult("No active session — nothing to revoke.");
      }
      const result = await revokeSession(config, sessionId, session, {
        reason: args.reason,
        cascade: args.cascade,
      });
      appendTrustOp(runtimeState, sessionId, {
        operation: "Revoke",
        trustId: result.trustId,
        reason: args.reason,
        ok: result.ok,
      });
      await saveRuntimeState(config.runtimeFile, runtimeState);
      if (!result.ok) {
        return toTextResult(`Revoke failed: ${result.error || "unknown error"}`);
      }
      const cascadedNote = result.cascadedRevocations?.length
        ? ` (${result.cascadedRevocations.length} descendants cascaded)`
        : "";
      return toTextResult(`Token revoked. trustId=${result.trustId || "n/a"}${cascadedNote}`, {
        trustId: result.trustId,
        cascaded: result.cascadedRevocations || [],
      });
    }
  );

  server.registerTool(
    "trust_reanchor",
    {
      title: "Re-anchor intent plan (Trust Update)",
      description:
        "Sign a delta δ(h_P → h'_P) for an updated plan, preserving the " +
        "tamper-evident lineage in the IAP audit log. Re-mints the working " +
        "token so subsequent tool calls succeed.",
      inputSchema: {
        updatedPlan: INTENT_PLAN_ZOD.describe(
          "The revised plan, in the format of register_intent_plan"
        ),
        reason: z
          .string()
          .optional()
          .describe("Why the plan changed — surfaces in the audit timeline"),
      },
    },
    async (args) => {
      const { config, runtimeState, sessionId, session } = await resolveActiveSession();
      const { plan: updatedPlan, rejected } = readPlan(args.updatedPlan, config);
      if (rejected) return rejected;
      if (!session) {
        return toTextResult("No active session — nothing to reanchor.");
      }
      const result = await reanchorSession(
        config,
        sessionId,
        session,
        updatedPlan,
        args.reason || "armorclaude:operator-reanchor"
      );
      appendTrustOp(runtimeState, sessionId, {
        operation: "ReAnchor",
        trustId: result.trustId,
        toHash: result.plan_hash,
        reason: args.reason,
        ok: result.ok,
      });
      await saveRuntimeState(config.runtimeFile, runtimeState);
      if (!result.ok) {
        return toTextResult(`Reanchor failed: ${result.error || "unknown error"}`);
      }
      return toTextResult(
        `ReAnchor recorded. trustId=${result.trustId || "n/a"} plan hash ${(result.plan_hash || "").slice(0, 12)}`,
        { trustId: result.trustId, toHash: result.plan_hash }
      );
    }
  );

  server.registerTool(
    "trust_delegate",
    {
      title: "Delegate subtree of plan (Trust Update)",
      description:
        "Issue a subtree-bounded child token plus a Merkle inclusion proof. " +
        "The sub-agent receives authority confined to the named subtree path.",
      inputSchema: {
        subtreePath: z
          .string()
          .min(1)
          .describe("Plan subtree this delegation covers, e.g. /steps/[1]"),
        validitySeconds: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Override the default validity"),
        delegateAgentId: z.string().optional().describe("Names the child token's agent"),
        delegateApiKeyId: z
          .string()
          .optional()
          .describe("The child's key, an active key of your org; defaults to yours"),
      },
    },
    async (args) => {
      const { config, runtimeState, sessionId, session } = await resolveActiveSession();
      if (!session) {
        return toTextResult("No active session — nothing to delegate.");
      }
      const result = await delegateSession(config, session, {
        subtreePath: args.subtreePath,
        validitySeconds: args.validitySeconds,
        delegateAgentId: args.delegateAgentId,
        delegateApiKeyId: args.delegateApiKeyId,
      });
      appendTrustOp(runtimeState, sessionId, {
        operation: "Delegate",
        trustId: result.trustId,
        reason: `delegate ${args.subtreePath} to ${args.delegateAgentId || "this key"}`,
        ok: result.ok,
      });
      await saveRuntimeState(config.runtimeFile, runtimeState);
      if (!result.ok) {
        return toTextResult(`Delegate failed: ${result.error || "unknown error"}`);
      }
      return toTextResult(
        `Delegation issued. trustId=${result.trustId || "n/a"} subtreePath=${args.subtreePath}`,
        { trustId: result.trustId, delegatedToken: result.delegatedToken?.jwtToken ?? null }
      );
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[armorclaude-policy] ${message}\n`);
  process.exitCode = 1;
});
