#!/usr/bin/env node
// Handlers run concurrently; runtime-state writes are serialized per session,
// or simultaneous hooks lose each other's read-modify-write updates.

import { createServer } from "node:net";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { REQUEST_CONFIG_KEYS, loadConfig, loginEnforcement } from "./lib/config.mjs";
import { daemonSocketPath, prepareDaemonSocketDir } from "./lib/daemon-socket.mjs";
import { seedBuiltinProfiles } from "./lib/policy-profiles.mjs";
import { LOGIN_TAG, createAuditWal, loginTag } from "./lib/audit-wal.mjs";
import { edgeFor, plugin } from "./lib/edge.mjs";
import { noteOutcome } from "./lib/backend-posture.mjs";
import { runtimeSessionStore } from "./lib/session-store.mjs";
import { sendQueuedRevokes } from "./lib/trust-ops.mjs";
import { ensurePrivateDirSync, writePrivateFileSync } from "./lib/fs-store.mjs";
import { appendDaemonLog, capDaemonLog, daemonLogPath } from "./lib/daemon-log.mjs";
import {
  handleSessionStart,
  handleUserPromptExpansion,
  handleUserPromptSubmit,
  handlePreToolUse,
  handlePostToolUse,
  handlePostToolUseFailure,
  handleStop,
  handleSessionEnd,
} from "./lib/engine.mjs";
import {
  journalHook,
  obsFlushAll,
  obsReleaseIdle,
  obsRetryBacklog,
  obsServeAsDaemon,
} from "./lib/observability.mjs";
import { DAEMON_VERSION } from "./lib/daemon-version.mjs";
import { launchLiveUsage } from "./lib/usage-sync-launch.mjs";
import { sessionOutput } from "./lib/relogin.mjs";

const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const MAX_LINE_BYTES = 256 * 1024; // 256 KB per JSON message

let config = loadConfig();
ensurePrivateDirSync(config.dataDir);
// Seed built-in profiles eagerly so new templates are available immediately
// after a daemon restart — no lazy first-access required.
await seedBuiltinProfiles(config);

const socketPath = daemonSocketPath(config.dataDir);
prepareDaemonSocketDir(socketPath);
const pidPath = path.join(config.dataDir, "daemon.pid");

function claimPid() {
  if (existsSync(pidPath)) {
    try {
      const existing = parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (Number.isFinite(existing) && existing !== process.pid) {
        // Is the existing process still alive?
        try {
          process.kill(existing, 0);
          process.stderr.write(
            `[armorclaude-daemon] another daemon is already running (pid=${existing}). Exiting.\n`
          );
          process.exit(0);
        } catch {
          // stale PID file — owner is dead. Take over.
          process.stderr.write(
            `[armorclaude-daemon] cleaning stale PID file (was pid=${existing})\n`
          );
        }
      }
    } catch {
      // unreadable / malformed — overwrite
    }
  }
  writePrivateFileSync(pidPath, String(process.pid));
}

function cleanupSocket() {
  try {
    if (existsSync(socketPath)) unlinkSync(socketPath);
  } catch {
    /* empty */
  }
}

function cleanupPid() {
  try {
    if (existsSync(pidPath)) {
      const owner = parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (owner === process.pid) unlinkSync(pidPath);
    }
  } catch {
    /* empty */
  }
}

claimPid();
cleanupSocket();

function requestConfigSignature(cfg) {
  return JSON.stringify(REQUEST_CONFIG_KEYS.map((k) => cfg?.[k] ?? ""));
}

function effectiveConfigFor(configEnv) {
  if (!configEnv || typeof configEnv !== "object") return config;
  if (requestConfigSignature(configEnv) === requestConfigSignature(config)) return config;
  const merged = { ...config };
  for (const k of REQUEST_CONFIG_KEYS) {
    if (configEnv[k] !== undefined) merged[k] = configEnv[k];
  }
  Object.assign(merged, loginEnforcement(merged.apiKey, merged.orgMonitor, merged.orgModeUnknown));
  if (configEnv.backendEndpoint) {
    merged.csrgEndpoint = config.csrgEndpoint || configEnv.backendEndpoint;
  }
  if (config.debug) {
    const before = config.apiKey ? config.apiKey.slice(0, 12) : "(unset)";
    const after = merged.apiKey ? merged.apiKey.slice(0, 12) : "(unset)";
    process.stderr.write(
      `[daemon] per-request config overlay: apiKey ${before} -> ${after} obsEnabled=${merged.observabilityEnabled}\n`
    );
  }
  return merged;
}

// All hooks for the same session_id execute in order, even if they arrive
// concurrently from multiple connections, so runtime-state.json read/write
// stays atomic. Different sessions run independently (in parallel).
const sessionLocks = new Map();
function withSessionLock(sessionId, fn) {
  if (!sessionId) return fn(); // no lock needed if there's no session
  const prev = sessionLocks.get(sessionId) || Promise.resolve();
  const result = prev.then(() => fn());
  const next = result.catch(() => null);
  sessionLocks.set(sessionId, next);
  next.finally(() => {
    if (sessionLocks.get(sessionId) === next) sessionLocks.delete(sessionId);
  });
  return result;
}

const AUDIT_FLUSH_INTERVAL_MS = 5_000;
const AUDIT_FLUSH_THRESHOLD = 100;
const auditRoot = path.join(config.dataDir, "audit");
const logins = new Map();
let auditFlush = null;

function loginWal(tag) {
  if (!logins.has(tag))
    logins.set(tag, { cfg: null, wal: createAuditWal({ dataDir: config.dataDir, login: tag }) });
  return logins.get(tag);
}

function trackLogin(cfg) {
  if (cfg.auditEnabled && cfg.apiKey) loginWal(loginTag(cfg.backendEndpoint, cfg.apiKey)).cfg = cfg;
}

function adoptAuditDir() {
  if (!existsSync(auditRoot)) return;
  for (const name of readdirSync(auditRoot)) {
    if (LOGIN_TAG.test(name)) loginWal(name);
    else {
      rmSync(path.join(auditRoot, name), { recursive: true, force: true });
      appendDaemonLog(
        config.dataDir,
        `[armorclaude-daemon] deleted audit/${name}: rows not tagged with a login at=${new Date().toISOString()}`
      );
    }
  }
}

function flushAudit(reason) {
  auditFlush ??= shipAudit(reason).finally(() => (auditFlush = null));
  return auditFlush;
}

async function shipAudit(reason) {
  for (const entry of logins.values()) {
    if (entry.cfg) await shipLogin(entry.cfg, reason);
  }
}

// A row written before its session's mint gets the minted plan id; while the keeper is still
// minting, the queue holds that session's rows (at most 30 s).
function planIdOf(cfg) {
  let sessions = {};
  try {
    sessions = JSON.parse(readFileSync(cfg.runtimeFile, "utf8")).sessions ?? {};
  } catch {
    // No runtime file yet: rows go as they are.
  }
  return (sessionId) => {
    const state = sessions[sessionId]?.keeper?.state;
    if (state?.kind === "pending") return "pending";
    return state?.token?.planId;
  };
}

// The SDK's queue reads the WAL's files, sends through the proxy, re-queues rows conmap deferred
// and quarantines rows it calls invalid; a key, quota or edge error keeps every row.
async function shipLogin(cfg, reason) {
  const edge = edgeFor(cfg, { inProcessHook: false });
  if (edge.kind !== "ready") return;
  const queue = plugin().auditQueue(edge, cfg.dataDir, {
    batchRows: AUDIT_FLUSH_THRESHOLD,
    resolvePlanId: planIdOf(cfg),
  });
  try {
    while ((await queue.drainOnce()).status === "sent");
  } catch (err) {
    noteOutcome(cfg, err);
    if (config.debug)
      process.stderr.write(
        `[daemon] audit flush failed reason=${reason} err=${err?.message ?? err}\n`
      );
  }
}

adoptAuditDir();
trackLogin(config);

async function enqueueAudit(dto, login) {
  if (!dto || typeof dto !== "object" || !LOGIN_TAG.test(login ?? "")) return;
  const { wal } = loginWal(login);
  try {
    await wal.appendLine(dto);
    if ((await wal.pendingBytes()) > 100_000) flushAudit("threshold");
  } catch (err) {
    process.stderr.write(
      `[armorclaude-daemon] audit row rejected: ${err?.message ?? err} tool=${dto.tool} at=${new Date().toISOString()}\n`
    );
  }
}

const auditTimer = setInterval(() => {
  flushAudit("interval");
}, AUDIT_FLUSH_INTERVAL_MS);
auditTimer.unref();

// Hooks read the policy bundle from disk; this keeps it under 30 s old for every login seen.
const BUNDLE_REVALIDATE_MS = 30_000;
async function revalidateBundles() {
  for (const { cfg } of logins.values()) {
    const edge = cfg ? edgeFor(cfg, { inProcessHook: false }) : null;
    if (edge?.kind !== "ready") continue;
    const store = plugin().bundleStore(edge, cfg.dataDir);
    const agents = [cfg.policyAgentId, cfg.legacyPolicyAgentId].filter(Boolean);
    await Promise.all(
      agents.map((agent) =>
        store.revalidate(agent, "background").then(
          () => noteOutcome(cfg, { status: 200 }),
          (err) => noteOutcome(cfg, err)
        )
      )
    );
  }
}
setInterval(() => void revalidateBundles(), BUNDLE_REVALIDATE_MS).unref();

// SessionEnd queues its revoke here; the file is taken whole, so a request is sent once.
function takeRevokeRequests(cfg) {
  const file = path.join(cfg.dataDir, "revoke-requests.jsonl");
  const taken = `${file}.${process.pid}`;
  try {
    renameSync(file, taken);
  } catch {
    return [];
  }
  const lines = readFileSync(taken, "utf8").split("\n").filter(Boolean);
  rmSync(taken, { force: true });
  return lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// The SDK keeper mints, refreshes and re-anchors each login's session tokens here, so no hook
// waits on a mint. It works only on sessions a hook marked for it.
const KEEPER_TICK_MS = 5_000;
let keeperRun = null;
function tickKeepers() {
  keeperRun ??= (async () => {
    for (const { cfg } of logins.values()) {
      const edge = cfg ? edgeFor(cfg, { inProcessHook: false }) : null;
      if (edge?.kind !== "ready") continue;
      const errors = await plugin()
        .tick({
          store: runtimeSessionStore(cfg),
          edge,
          userId: cfg.userId,
          agentId: cfg.agentId,
          validitySeconds: cfg.validitySeconds,
        })
        .catch((err) => [err]);
      for (const err of errors) noteOutcome(cfg, err);
      await sendQueuedRevokes(cfg, takeRevokeRequests(cfg)).catch(() => undefined);
    }
  })().finally(() => (keeperRun = null));
  return keeperRun;
}
setInterval(() => void tickKeepers(), KEEPER_TICK_MS).unref();

// `cfg` is the per-request effective config snapshot (see effectiveConfigFor)
// so enforcement + audit gating never read a module-global that a concurrent
// session mutated between enqueue and execution.
async function dispatchHook(event, input, cfg) {
  switch (event) {
    case "SessionStart":
      return handleSessionStart(input, cfg);
    case "UserPromptExpansion":
      return handleUserPromptExpansion(input, cfg);
    case "UserPromptSubmit":
      return handleUserPromptSubmit(input, cfg);
    case "PreToolUse":
      return handlePreToolUse(input, cfg);
    case "PostToolUse":
      return handlePostToolUse(input, cfg);
    case "PostToolUseFailure":
      return handlePostToolUseFailure(input, cfg);
    case "Stop": {
      const out = await handleStop(input, cfg);
      // Started, not awaited: SessionEnd waits on this session's lock, and Claude Code cancels a
      // SessionEnd hook after about 1.5 s. Rows stay in the WAL until an upload succeeds.
      flushAudit("stop").catch(() => undefined);
      return out;
    }
    case "SessionEnd": {
      const out = await handleSessionEnd(input, cfg);
      flushAudit("session_end").catch(() => undefined);
      return out;
    }
    default:
      throw new Error(`unknown event: ${event}`);
  }
}

function syncUsageAfter(event, cfg, input) {
  if (event === "Stop") launchLiveUsage(cfg, input);
}

let lastActivity = Date.now();
const idleTimer = setInterval(() => {
  try {
    capDaemonLog(daemonLogPath(config.dataDir));
  } catch (err) {
    process.stderr.write(`[armorclaude-daemon] daemon.log cap failed: ${err?.message ?? err}\n`);
  }
  obsReleaseIdle(IDLE_TIMEOUT_MS);
  obsRetryBacklog();
  if (Date.now() - lastActivity > IDLE_TIMEOUT_MS) {
    process.stderr.write(
      `[armorclaude-daemon] idle for ${IDLE_TIMEOUT_MS / 60_000} min, exiting pid=${process.pid} at=${new Date().toISOString()}\n`
    );
    shutdown(0);
  }
}, 60_000);
idleTimer.unref();

function bumpActivity() {
  lastActivity = Date.now();
}

const server = createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    if (buf.length > MAX_LINE_BYTES * 4) {
      // Pathological: client is dumping huge lines. Close to protect us.
      socket.destroy(new Error("payload too large"));
      return;
    }
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.length > MAX_LINE_BYTES) {
        socket.write(JSON.stringify({ error: "line too large" }) + "\n");
        continue;
      }
      handleLine(line, socket).catch((err) => {
        try {
          socket.write(JSON.stringify({ error: err?.message ?? String(err) }) + "\n");
        } catch {
          /* empty */
        }
      });
    }
  });
  socket.on("error", () => {
    /* clients come and go; ignore */
  });
});

async function handleLine(rawLine, socket) {
  bumpActivity();
  if (!rawLine.trim()) return;
  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    socket.write(JSON.stringify({ error: "invalid JSON" }) + "\n");
    return;
  }
  const reqId = typeof msg?.reqId === "string" ? msg.reqId : null;
  switch (msg?.type) {
    case "ping": {
      socket.write(
        JSON.stringify({ reqId, ok: true, version: DAEMON_VERSION, uptime: process.uptime() }) +
          "\n"
      );
      return;
    }
    case "audit_enqueue": {
      // Fire-and-forget at the *protocol* level (no reply), but we await
      // the WAL write so the disk record is durable before the daemon
      // moves on. Without the await a crash between read and write loses
      // the audit row even though the WAL exists for exactly this reason.
      try {
        await enqueueAudit(msg.dto, msg.login);
      } catch (err) {
        if (config.debug)
          process.stderr.write(`[daemon] enqueueAudit failed: ${err?.message ?? err}\n`);
      }
      return;
    }
    case "shutdown": {
      socket.write(JSON.stringify({ reqId, ok: true, shuttingDown: true }) + "\n");
      shutdown(0);
      return;
    }
    case "hook": {
      const event = String(msg.event || "");
      const input = msg.input ?? {};
      const sessionId = typeof input.session_id === "string" ? input.session_id : "";
      const effectiveConfig = effectiveConfigFor(msg.configEnv);
      trackLogin(effectiveConfig);
      let output;
      try {
        output = await withSessionLock(sessionId, async () =>
          sessionOutput(
            event,
            input,
            effectiveConfig,
            await dispatchHook(event, input, effectiveConfig)
          )
        );
      } catch (err) {
        const message = err?.message ?? String(err);
        appendDaemonLog(
          config.dataDir,
          `[armorclaude-daemon] ${event} handler failed session=${sessionId} at=${new Date().toISOString()}: ${err?.stack ?? message}`
        );
        socket.write(JSON.stringify({ reqId, handlerError: message }) + "\n");
        return;
      }
      await journalHook(event, input, output, effectiveConfig);
      socket.write(JSON.stringify({ reqId, output }) + "\n");
      // Mint now for a plan this call handed over; the timer covers refreshes and retries.
      if (event === "PreToolUse") void tickKeepers();
      syncUsageAfter(event, effectiveConfig, input);
      return;
    }
    default: {
      socket.write(JSON.stringify({ reqId, error: `unknown type: ${msg?.type}` }) + "\n");
    }
  }
}

server.on("error", (err) => {
  process.stderr.write(`[armorclaude-daemon] server error: ${err?.message ?? err}\n`);
  if (!server.listening) shutdown(1);
});

await obsServeAsDaemon(config);
server.listen(socketPath, () => {
  // 0600 so only this user can connect (defense in depth — Unix sockets
  // already inherit dir perms, but we set explicitly).
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    /* best-effort */
  }
  process.stderr.write(
    `[armorclaude-daemon] listening on ${socketPath} pid=${process.pid} version=${DAEMON_VERSION} at=${new Date().toISOString()}\n`
  );
});

let stopping = null;
function shutdown(code) {
  stopping ??= stopAndExit(code);
  return stopping;
}

async function stopAndExit(code) {
  server.close();
  await flushAudit("shutdown").catch(() => undefined);
  cleanupSocket();
  cleanupPid();
  await obsFlushAll();
  process.exit(code);
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
// SIGHUP re-reads the login profile without restarting the daemon.
process.on("SIGHUP", () => {
  try {
    const fresh = loadConfig();
    const before = config.apiKey ? config.apiKey.slice(0, 16) : "(unset)";
    const after = fresh.apiKey ? fresh.apiKey.slice(0, 16) : "(unset)";
    config = fresh;
    trackLogin(fresh);
    process.stderr.write(
      `[armorclaude-daemon] SIGHUP: config reloaded. apiKey prefix: ${before} -> ${after}\n`
    );
  } catch (err) {
    process.stderr.write(`[armorclaude-daemon] SIGHUP reload failed: ${err?.message ?? err}\n`);
  }
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`[armorclaude-daemon] uncaught: ${err?.stack ?? err}\n`);
  shutdown(1);
});
