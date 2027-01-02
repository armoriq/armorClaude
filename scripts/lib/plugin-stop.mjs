import { existsSync } from "node:fs";
import path from "node:path";
import { claudeConfigDir } from "./claude-paths.mjs";
import { firstSetting } from "./self-update.mjs";

export const HOOK_IDLE_MS = 30 * 60_000;
export const STOP_CHECK_MS = Number(process.env.ARMORCLAUDE_STOP_CHECK_MS) || 60_000;

// Claude Code names the data directory after the plugin id with every other character made "-".
const dataDirName = (pluginId) => pluginId.replace(/[^A-Za-z0-9_-]/g, "-");

/** Whether Claude Code settings turn this plugin off; an open session keeps its hooks until a reload. */
export async function pluginTurnedOff({
  dataDir,
  cwd = process.env.CLAUDE_PROJECT_DIR,
  configDir = claudeConfigDir(),
  managed,
}) {
  const name = path.basename(dataDir);
  const enabled = await firstSetting(
    (settings) =>
      Object.entries(settings?.enabledPlugins ?? {}).find(([id]) => dataDirName(id) === name)?.[1],
    { configDir, cwd, ...(managed ? { managed } : {}) }
  );
  return enabled === false;
}

/** Why a background process should stop, or null while the plugin's hooks still reach it. */
export function pluginStopReason({ dataDir, lastHookAt, now = Date.now() }) {
  if (now - lastHookAt > HOOK_IDLE_MS) return `no hook ran for ${HOOK_IDLE_MS / 60_000} min`;
  if (!existsSync(dataDir)) return "the plugin's data directory was removed";
  return null;
}
