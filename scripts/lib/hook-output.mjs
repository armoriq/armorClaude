export const DECISION_CODE = Symbol("armorclaude.decisionCode");

function preToolDecision(code, permissionDecision, permissionDecisionReason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason,
    },
    [DECISION_CODE]: code,
  };
}

export const denyPreTool = (code, reason) => preToolDecision(code, "deny", reason);

export const askPreTool = (code, reason) => preToolDecision(code, "ask", reason);

/** Omitting permissionDecision defers to Claude Code's own permission prompts; setting allow would bypass them. */
export function allowWithNotice(systemMessage) {
  return {
    systemMessage,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
    },
  };
}

export function isBillingError(message) {
  return /subscription is required|active ArmorIQ Pro|billing cannot be verified|payment required|\b402\b/i.test(
    String(message || "")
  );
}

export const MODE_NOTE = "armorclaudeModeNote";

const MODE_NOTES = {
  enforce: "ArmorIQ Tools mode is now Block: ArmorClaude enforces your organization's policies.",
  quiet:
    "ArmorIQ Tools mode is now Quiet: calls run without enforcement and ArmorClaude stays silent.",
  chat: "ArmorIQ Tools mode is now Show in chat: calls run without enforcement, and ArmorClaude says what Block would have done.",
};

export const toolsMode = (config) =>
  config.orgModeUnknown || config.unconfigured || config.orgModeUnreached
    ? null
    : config.orgMonitor
      ? config.orgMonitorNotices
        ? "chat"
        : "quiet"
      : "enforce";

export const modeNoteFor = (mode) => MODE_NOTES[mode];

export function blockPrompt(reason) {
  return {
    decision: "block",
    reason,
  };
}

const ARMOR_REPLY = "(ArmorClaude — handled OK)\n";

/** Only a block hides /armor text from the model; Claude Code prefixes it with "operation blocked by hook:". */
export function armorReply(reason) {
  return blockPrompt(`${ARMOR_REPLY}${reason}`);
}

export const isArmorReply = (output) =>
  output?.decision === "block" && String(output.reason ?? "").startsWith(ARMOR_REPLY);

export function addPromptContext(context, hookEventName = "UserPromptSubmit") {
  return {
    hookSpecificOutput: {
      hookEventName,
      additionalContext: context,
    },
  };
}
