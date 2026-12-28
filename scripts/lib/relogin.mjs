import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import { loginCommand } from "./config.mjs";
import { monitorAfterFetch } from "./org-mode.mjs";
import { writePrivateFileSync } from "./fs-store.mjs";
import { MODE_NOTE, isArmorReply } from "./hook-output.mjs";
import { getSession, loadRuntimeState, saveRuntimeState, upsertSession } from "./runtime-state.mjs";

export const reloginNotice = (backend) =>
  `ArmorIQ: sign in again to keep sending armorclaude data. Run: ${loginCommand(backend)} --force`;

function markerFile({ dataDir, observabilityEndpoint, apiKey }) {
  const binding = createHash("sha256").update(`${observabilityEndpoint}\n${apiKey}`).digest("hex");
  return path.join(dataDir, `relogin-required-${binding.slice(0, 16)}`);
}

export function markReloginRequired(config) {
  writePrivateFileSync(markerFile(config), "");
}

export function noteTokenUsageResult(config, result) {
  if (result?.reloginRequired) markReloginRequired(config);
}

async function reloginRequired(config) {
  try {
    await access(markerFile(config));
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

async function claimNotice(config, sessionId) {
  const runtimeState = await loadRuntimeState(config.runtimeFile);
  if (getSession(runtimeState, sessionId)?.reloginNoticeShown) return false;
  upsertSession(runtimeState, sessionId, { reloginNoticeShown: true });
  await saveRuntimeState(config.runtimeFile, runtimeState);
  return true;
}

export async function sessionOutput(event, input, config, withNote) {
  const { [MODE_NOTE]: note, ...rest } = withNote ?? {};
  const output = withNote && (Object.keys(rest).length ? rest : null);
  const shown = await hookOutput(event, input, config, output);
  if (!note) return shown;
  return {
    ...shown,
    systemMessage: shown?.systemMessage ? `${note}\n\n${shown.systemMessage}` : note,
  };
}

async function hookOutput(event, input, config, output) {
  // An /armor reply answers the person who typed the command, so Monitor keeps it.
  if (isArmorReply(output)) return output;
  if (event === "SessionStart" ? monitorAfterFetch(config) : config.orgMonitor)
    return event === "PreToolUse" && config.orgMonitorNotices ? output : null;
  const sessionId = typeof input?.session_id === "string" ? input.session_id : "";
  if (!sessionId || event === "SessionEnd" || !config.apiKey) return output;
  if (!(await reloginRequired(config)) || !(await claimNotice(config, sessionId))) return output;
  const systemMessage = output?.systemMessage
    ? `${output.systemMessage}\n\n${reloginNotice(config.backendEndpoint)}`
    : reloginNotice(config.backendEndpoint);
  return { ...output, systemMessage };
}
