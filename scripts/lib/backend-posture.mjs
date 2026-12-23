import { normalizeToolName } from "./common.mjs";
import { appendDaemonLog } from "./daemon-log.mjs";
import { edgeFor, plugin } from "./edge.mjs";

export const UNREACHABLE_FOR_MS = 30_000;

const CAPABILITIES = {
  read: ["read", "glob", "grep", "ls", "notebookread"],
  write: ["write", "edit", "multiedit", "notebookedit", "apply_patch"],
  shell: ["bash", "bashoutput", "killshell", "killbash", "powershell"],
  web: ["webfetch", "websearch"],
};
const CAPABILITY_BY_TOOL = new Map(
  Object.entries(CAPABILITIES).flatMap(([capability, tools]) => tools.map((t) => [t, capability]))
);

export function capabilityOf(toolName) {
  const norm = normalizeToolName(toolName);
  if (norm.startsWith("mcp__")) return "mcp";
  return CAPABILITY_BY_TOOL.get(norm) ?? "other";
}

/** How the login stands with ArmorIQ, from the SDK's posture file for this login. */
export function postureOf(config) {
  if (!config.apiKey) return { kind: "signed_out" };
  const edge = edgeFor(config, { inProcessHook: true });
  return edge.kind === "ready"
    ? plugin().readPosture(config.dataDir, edge.loginTag)
    : { kind: "signed_out" };
}

/** True only when ArmorIQ rejected this login's key (401 key_rejected), not on any other error. */
export function signedOut(config) {
  return Boolean(config.apiKey) && postureOf(config).kind === "key_rejected";
}

/** Records what a call to ArmorIQ answered (a response or the error it raised) for this login. */
export function noteOutcome(config, outcome) {
  if (!config.apiKey) return;
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") return;
  // The posture reads any error but an outage as unreachable too, so a bug would look like one.
  if (outcome instanceof Error && outcome.name !== "EdgeUnavailableError") {
    try {
      const message = String(outcome.message).split(config.apiKey).join("[redacted]");
      appendDaemonLog(
        config.dataDir,
        `[armorclaude] ArmorIQ call failed: ${outcome.name}: ${message} at=${new Date().toISOString()}`
      );
    } catch {
      // Unwritable data dir: the posture is still recorded below.
    }
  }
  try {
    plugin().notePosture(config.dataDir, edge.loginTag, outcome);
  } catch {
    // Unwritable data dir: the next call records it again.
  }
}
