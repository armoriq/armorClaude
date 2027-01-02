import { spawn } from "node:child_process";
import { closeSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deviceIdentity } from "./device.mjs";
import {
  ensurePrivateDirSync,
  isAlive,
  openPrivateSync,
  writePrivateFile,
  writePrivateFileSync,
} from "./fs-store.mjs";

export { isAlive };
import { claudeConfigDir } from "./claude-paths.mjs";
import { isSessionId, liveDir, liveTranscript, projectsDir } from "./live-usage.mjs";
import { turnStore } from "./turn-latency.mjs";
import {
  anySessionAnswers,
  endSession,
  harnessProcess,
  registerSession,
} from "./usage-sessions.mjs";

const LOG_MAX_BYTES = 1024 * 1024;
const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_SCRIPT = path.join(SCRIPTS, "usage-live.mjs");
const WORKER_SCRIPT = path.join(SCRIPTS, "usage-worker.mjs");

function lockHeld(lockPath) {
  try {
    const owner = Number(readFileSync(lockPath, "utf8").trim());
    return Boolean(owner) && isAlive(owner);
  } catch {
    return false;
  }
}

function logSize(logPath) {
  try {
    return statSync(logPath).size;
  } catch {
    return 0;
  }
}

function childEnv(config) {
  const overrides = {
    CLAUDE_PLUGIN_DATA: config.dataDir,
    ARMORCLAUDE_RUNTIME_FILE: config.runtimeFile,
    CLAUDE_PLUGIN_OPTION_API_KEY: config.apiKey,
    ARMORIQ_ENV: config.armoriqEnv,
    ARMORIQ_BACKEND_URL: config.backendEndpoint,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR?.trim() && claudeConfigDir(),
  };
  const env = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) if (value) env[key] = value;
  env.CLAUDE_PLUGIN_OPTION_DISABLE_OBSERVABILITY = "false";
  env.CLAUDE_PLUGIN_OPTION_DISABLE_USAGE_SYNC = "false";
  return env;
}

function spawnDetached(config, args) {
  const logPath = path.join(config.dataDir, "usage-sync.log");
  const logFd = openPrivateSync(logPath, logSize(logPath) > LOG_MAX_BYTES ? "w" : "a");
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", "ignore", logFd],
      cwd: config.dataDir,
      env: childEnv(config),
    });
    child.once("error", (err) => {
      process.stderr.write(`[armorclaude] usage sync failed to start: ${err?.message ?? err}\n`);
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

const usageDir = (config) =>
  liveDir(config.dataDir, {
    backend: config.backendEndpoint,
    product: config.productSlug,
    userId: config.userId,
    deviceId: deviceIdentity().deviceId,
  });

function ensureWorker(config, dir) {
  if (!lockHeld(path.join(dir, "worker.lock"))) spawnDetached(config, [WORKER_SCRIPT, "--serve"]);
}

async function startSession(config, sessionId) {
  const harness = harnessProcess();
  if (!harness) return;
  const dir = usageDir(config);
  await registerSession(dir, sessionId, harness);
  ensureWorker(config, dir);
}

const TRACKED = {
  SessionStart: startSession,
  SessionEnd: (config, sessionId) => endSession(usageDir(config), sessionId),
  UserPromptSubmit: (config, sessionId) => turnStore(usageDir(config)).start(sessionId, Date.now()),
  Stop: (config, sessionId) => turnStore(usageDir(config)).stop(sessionId, Date.now()),
};

const hookMark = (dir) => path.join(dir, "hook.at");

/** When a hook of this login last ran, so the worker can tell the plugin stopped running. */
export function lastHookAt(dir) {
  try {
    return Number(readFileSync(hookMark(dir), "utf8")) || null;
  } catch {
    return null;
  }
}

async function markHook(dir) {
  const now = Date.now();
  if (now - (lastHookAt(dir) ?? 0) < 60_000) return;
  await writePrivateFile(hookMark(dir), String(now));
}

// A plugin turned off in settings keeps its hooks in sessions opened earlier; those start no worker.
const reportsUsage = (config) => Boolean(config?.usageSyncEnabled && !config.pluginOff);

export async function trackUsageSession(event, input, config) {
  if (!reportsUsage(config) || !isSessionId(input?.session_id)) return;
  const track = Object.hasOwn(TRACKED, event) ? TRACKED[event] : null;
  try {
    const dir = usageDir(config);
    await markHook(dir);
    if (track) await track(config, input.session_id);
  } catch (err) {
    process.stderr.write(`[armorclaude] usage session tracking failed: ${err?.message ?? err}\n`);
  }
}

export function launchLiveUsage(config, input) {
  if (!reportsUsage(config)) return false;
  const sessionId = input?.session_id;
  const transcript = liveTranscript(projectsDir(), sessionId, input?.transcript_path);
  if (!transcript) return false;
  try {
    const dir = usageDir(config);
    ensurePrivateDirSync(dir);
    writePrivateFileSync(path.join(dir, `${sessionId}.pending`), "");
    spawnDetached(config, [LIVE_SCRIPT, sessionId, transcript]);
    if (anySessionAnswers(dir)) ensureWorker(config, dir);
    return true;
  } catch (err) {
    process.stderr.write(`[armorclaude] usage upload failed to start: ${err?.message ?? err}\n`);
    return false;
  }
}
