import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { nowEpochSeconds } from "./common.mjs";
import { readJson, withFileLock, writeJson } from "./fs-store.mjs";

const MAX_SESSION_AGE_SECONDS = 60 * 60 * 24;
// What the file held when this copy was loaded; saveRuntimeState applies only what changed since.
const LOADED = Symbol("runtime state as loaded");

export async function loadRuntimeState(runtimeFilePath) {
  const initial = { sessions: {}, mcpRegistry: {} };
  const raw = await readJson(runtimeFilePath, initial);
  const sessions =
    raw && typeof raw === "object" && raw.sessions && typeof raw.sessions === "object"
      ? raw.sessions
      : {};
  const mcpRegistry =
    raw && typeof raw === "object" && raw.mcpRegistry && typeof raw.mcpRegistry === "object"
      ? raw.mcpRegistry
      : {};
  const discoveredTools = Array.isArray(raw?.discoveredTools) ? raw.discoveredTools : [];
  const state = { sessions, mcpRegistry, discoveredTools };
  if (typeof raw?.activeSessionId === "string") state.activeSessionId = raw.activeSessionId;
  if (Number.isFinite(raw?.activeSessionAt)) state.activeSessionAt = raw.activeSessionAt;
  Object.defineProperty(state, LOADED, { value: structuredClone(state), enumerable: false });
  return state;
}

export function setActiveSessionId(runtimeState, sessionId) {
  if (!sessionId || typeof sessionId !== "string") return;
  runtimeState.activeSessionId = sessionId;
  runtimeState.activeSessionAt = nowEpochSeconds();
}

export function getActiveSessionId(runtimeState) {
  return typeof runtimeState?.activeSessionId === "string" ? runtimeState.activeSessionId : "";
}

export function getSession(runtimeState, sessionId) {
  if (!sessionId) {
    return undefined;
  }
  return runtimeState.sessions[sessionId];
}

export function upsertSession(runtimeState, sessionId, patch) {
  const prev = getSession(runtimeState, sessionId) || {};
  runtimeState.sessions[sessionId] = {
    ...prev,
    ...patch,
    updatedAt: nowEpochSeconds(),
  };
  return runtimeState.sessions[sessionId];
}

const POST_EXPIRY_GRACE_SECONDS = 60 * 60;

export function pruneSessions(runtimeState) {
  const now = nowEpochSeconds();
  for (const [sessionId, session] of Object.entries(runtimeState.sessions)) {
    const updatedAt = Number.isFinite(session.updatedAt) ? session.updatedAt : 0;
    if (now - updatedAt > MAX_SESSION_AGE_SECONDS) {
      delete runtimeState.sessions[sessionId];
      continue;
    }
    const expiresAt = Number.isFinite(session.expiresAt) ? session.expiresAt : 0;
    if (expiresAt > 0 && now - expiresAt > POST_EXPIRY_GRACE_SECONDS) {
      // The token is of no use any more. The plan, its expiry and the turn count still decide. With no
      // token left, a keeper record is the request for the next one.
      if (session.intentTokenRaw) delete session.keeper;
      session.intentTokenRaw = "";
    }
  }
}

const SESSION_ID = /^[\w-]{1,128}$/;

export const planCheckFile = (runtimeFilePath, sessionId) =>
  SESSION_ID.test(sessionId ?? "")
    ? path.join(path.dirname(runtimeFilePath), `plan-check.${sessionId}.json`)
    : null;

export function tokenPlanCheck(tokenRaw) {
  try {
    const planCheck = JSON.parse(tokenRaw)?.planCheck;
    return Array.isArray(planCheck?.deniedTools) && planCheck.deniedTools.length
      ? {
          deniedTools: planCheck.deniedTools,
          deniedReasons: Array.isArray(planCheck.deniedReasons) ? planCheck.deniedReasons : [],
        }
      : null;
  } catch {
    return null;
  }
}

async function syncPlanChecks(runtimeFilePath, runtimeState, prunedIds) {
  for (const sessionId of prunedIds) {
    const file = planCheckFile(runtimeFilePath, sessionId);
    if (file) await rm(file, { force: true });
  }
  for (const [sessionId, session] of Object.entries(runtimeState.sessions)) {
    const token = typeof session.intentTokenRaw === "string" ? session.intentTokenRaw : "";
    const synced = token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : "";
    const file = planCheckFile(runtimeFilePath, sessionId);
    if (!file || (session.planCheckSynced ?? "") === synced) continue;
    const planCheck = token ? tokenPlanCheck(token) : null;
    if (planCheck) await writeJson(file, planCheck);
    else await rm(file, { force: true });
    session.planCheckSynced = synced;
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Fields this copy changed since it was loaded win; every other field keeps what the file holds now.
function mergeFields(base = {}, ours, disk) {
  if (disk === undefined) return ours;
  const out = { ...disk };
  for (const key of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (same(ours[key], base[key])) continue;
    if (ours[key] === undefined) delete out[key];
    else out[key] = ours[key];
  }
  return out;
}

function mergeEntries(base = {}, ours = {}, disk = {}) {
  const out = { ...disk };
  for (const key of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (same(ours[key], base[key])) continue;
    if (ours[key] === undefined) delete out[key];
    else out[key] = mergeFields(base[key], ours[key], disk[key]);
  }
  return out;
}

function merged(ours, disk) {
  const base = ours[LOADED];
  if (!base) return ours;
  const state = {
    sessions: mergeEntries(base.sessions, ours.sessions, disk.sessions),
    mcpRegistry: mergeEntries(base.mcpRegistry, ours.mcpRegistry, disk.mcpRegistry),
    discoveredTools: [
      ...disk.discoveredTools,
      ...ours.discoveredTools.filter(
        (t) => !base.discoveredTools.includes(t) && !disk.discoveredTools.includes(t)
      ),
    ],
  };
  const pick = (key) => (same(ours[key], base[key]) ? disk[key] : ours[key]);
  if (pick("activeSessionId") !== undefined) state.activeSessionId = pick("activeSessionId");
  if (pick("activeSessionAt") !== undefined) state.activeSessionAt = pick("activeSessionAt");
  return state;
}

/**
 * Writes this copy's changes under runtime.json.lock: the file is read again and only the
 * sessions, fields and registry entries this copy changed since it was loaded are applied, so
 * another hook's write in between is kept. Nothing here waits on the network.
 */
export async function saveRuntimeState(runtimeFilePath, runtimeState) {
  await updateRuntimeLocked(runtimeFilePath, (state) => merged(runtimeState, state));
}

/**
 * Reads runtime.json under its lock, lets `change` edit it (or return a replacement) and writes it
 * back before releasing the lock. `change` must not wait on the network.
 */
export async function updateRuntimeLocked(runtimeFilePath, change) {
  await withFileLock(`${runtimeFilePath}.lock`, async () => {
    const current = await loadRuntimeState(runtimeFilePath);
    const state = change(current) ?? current;
    const before = Object.keys(state.sessions);
    pruneSessions(state);
    const pruned = before.filter((id) => !Object.hasOwn(state.sessions, id));
    await syncPlanChecks(runtimeFilePath, state, pruned);
    await writeJson(runtimeFilePath, state);
  });
}

export function upsertDiscoveredTool(runtimeState, toolName) {
  if (!toolName || typeof toolName !== "string") return;
  const name = toolName.trim();
  if (!name) return;
  if (!Array.isArray(runtimeState.discoveredTools)) {
    runtimeState.discoveredTools = [];
  }
  const normalized = name.toLowerCase();
  const existing = runtimeState.discoveredTools.map((t) => t.toLowerCase());
  if (!existing.includes(normalized)) {
    runtimeState.discoveredTools.push(name);
  }
}

export function getDiscoveredTools(runtimeState) {
  return Array.isArray(runtimeState?.discoveredTools) ? runtimeState.discoveredTools : [];
}

export function appendTrustOp(runtimeState, sessionId, op) {
  if (!sessionId || !op || typeof op !== "object") return;
  const session = getSession(runtimeState, sessionId);
  if (!session) return;
  if (!Array.isArray(session.trustOpsLog)) {
    session.trustOpsLog = [];
  }
  const entry = {
    ts: nowEpochSeconds(),
    operation: typeof op.operation === "string" ? op.operation : "Unknown",
    trustId: typeof op.trustId === "string" ? op.trustId : undefined,
    fromHash: typeof op.fromHash === "string" ? op.fromHash : undefined,
    toHash: typeof op.toHash === "string" ? op.toHash : undefined,
    reason: typeof op.reason === "string" ? op.reason : undefined,
    ok: op.ok !== false,
  };
  session.trustOpsLog.push(entry);
  session.updatedAt = entry.ts;
  return entry;
}

export function getTrustOps(runtimeState, sessionId) {
  const session = getSession(runtimeState, sessionId);
  return Array.isArray(session?.trustOpsLog) ? session.trustOpsLog : [];
}
