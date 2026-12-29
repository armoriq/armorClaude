import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loginTag } from "./audit-wal.mjs";
import { ensurePrivateDirSync } from "./fs-store.mjs";
import { extractAllowedActions } from "./intent-schema.mjs";
import { loadRuntimeState, updateRuntimeLocked } from "./runtime-state.mjs";

// The keeper's token, written into the fields the hooks read it from, the ones a mint inside a
// hook writes (mergeIntentIntoSession in engine.mjs).
function withKeeperToken(session, apiKey) {
  const state = session.keeper.state;
  if (state.kind === "revoked") return { ...session, intentTokenRaw: "", expiresAt: 0 };
  if (state.kind !== "active" && state.kind !== "pending_reanchor") return session;
  return {
    ...session,
    intentTokenRaw: JSON.stringify(state.token),
    plan: state.plan,
    allowedActions: [...extractAllowedActions(state.plan)],
    expiresAt: state.token.expiresAt,
    ...(apiKey.length >= 16 ? { apiKeyPrefix: apiKey.slice(0, 16) } : {}),
  };
}

// Hooks note activity in keeperActivityAt, outside the keeper record, so a hook saving its copy of
// the session never overwrites a token the daemon wrote in between.
function withActivity(session) {
  const record = structuredClone(session.keeper);
  const noted = session.keeperActivityAt ?? 0;
  return { ...record, lastActivityAt: Math.max(record.lastActivityAt ?? 0, noted) };
}

/**
 * The SDK keeper's SessionStore over runtime.json: each session's record lives in its `keeper`
 * field, every update runs under runtime.json.lock with the generation check, and no network call
 * runs under the lock.
 */
export function runtimeSessionStore(config) {
  const file = config.runtimeFile;
  const leaseFile = path.join(config.dataDir, "keeper.lease");
  const login = config.apiKey ? loginTag(config.backendEndpoint, config.apiKey) : null;
  // A record from before the login tag goes to any login, so a session in flight is not stranded.
  const ours = (keeper) => Boolean(keeper) && (!keeper.login || keeper.login === login);
  return {
    async read(sessionId) {
      const session = (await loadRuntimeState(file)).sessions[sessionId];
      return ours(session?.keeper) ? withActivity(session) : null;
    },

    async update(sessionId, expectedGeneration, next) {
      let applied = false;
      await updateRuntimeLocked(file, (state) => {
        const session = state.sessions[sessionId];
        if (!ours(session?.keeper) || session.keeper.generation !== expectedGeneration) return;
        const keeper = {
          ...next(structuredClone(session.keeper)),
          ...(session.keeper.login ? { login: session.keeper.login } : {}),
          generation: expectedGeneration + 1,
        };
        state.sessions[sessionId] = withKeeperToken({ ...session, keeper }, config.apiKey ?? "");
        applied = true;
      });
      return applied;
    },

    async activeSessions(since) {
      const { sessions } = await loadRuntimeState(file);
      return Object.entries(sessions)
        .filter(
          ([, session]) => ours(session.keeper) && withActivity(session).lastActivityAt >= since
        )
        .map(([id]) => id);
    },

    async keeperLease(pid, ttlMs) {
      try {
        const held = JSON.parse(readFileSync(leaseFile, "utf8"));
        if (held.pid !== pid && held.until > Date.now()) return false;
      } catch {
        // No lease yet, or a torn one: take it.
      }
      ensurePrivateDirSync(config.dataDir);
      const tmp = `${leaseFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ pid, until: Date.now() + ttlMs }), { mode: 0o600 });
      renameSync(tmp, leaseFile);
      return JSON.parse(readFileSync(leaseFile, "utf8")).pid === pid;
    },
  };
}
