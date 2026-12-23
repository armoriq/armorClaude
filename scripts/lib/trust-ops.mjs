import { edgeFor, plugin } from "./edge.mjs";
import { runtimeSessionStore } from "./session-store.mjs";

/** The session's signed token: the keeper's, else one a hook minted before the keeper ran. */
export function sessionToken(session) {
  const fromKeeper = session?.keeper?.state?.token;
  if (fromKeeper?.jwtToken && fromKeeper?.planId) return fromKeeper;
  try {
    const token = JSON.parse(session?.intentTokenRaw ?? "");
    return token?.jwtToken && token?.planId ? token : null;
  } catch {
    return null;
  }
}

// The trust calls run in the long-lived policy server or the daemon, never in a hook.
function trustContext(config) {
  const edge = edgeFor(config, { inProcessHook: false });
  return edge.kind === "ready" ? { transport: edge.backgroundTransport() } : null;
}

async function setKeeperState(config, sessionId, change) {
  const store = runtimeSessionStore(config);
  for (let attempt = 0; attempt < 3; attempt++) {
    const record = await store.read(sessionId);
    if (!record) return;
    const updated = await store.update(sessionId, record.generation, (current) => ({
      ...current,
      state: change(current.state),
    }));
    if (updated) return;
  }
}

async function withToken(config, session, call) {
  const ctx = trustContext(config);
  const token = sessionToken(session);
  if (!ctx) return { ok: false, error: "not signed in to ArmorIQ" };
  if (!token) return { ok: false, error: "the session has no signed intent token yet" };
  try {
    return { ok: true, ...(await call(ctx, token)) };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

/** Revokes the session's token at CSRG; the keeper then never mints for the session again. */
export async function revokeSession(config, sessionId, session, { reason, cascade }) {
  const result = await withToken(config, session, (ctx, token) =>
    plugin().revoke(ctx, token, reason, { cascade })
  );
  if (result.ok)
    await setKeeperState(config, sessionId, () => ({ kind: "revoked", at: Date.now() }));
  return result;
}

/** Ties the session's token to `plan` at CSRG; later checks run against the new plan. */
export async function reanchorSession(config, sessionId, session, plan, reason) {
  const result = await withToken(config, session, (ctx, token) =>
    plugin().reanchor(ctx, token, plan, reason)
  );
  if (result.ok) {
    await setKeeperState(config, sessionId, (state) =>
      state.kind === "active" || state.kind === "pending_reanchor"
        ? {
            kind: "active",
            plan,
            token: { ...state.token, plan },
            receivedAt: state.receivedAt,
            validitySeconds: state.validitySeconds,
          }
        : state
    );
  }
  return result;
}

/** Hands part of the session's plan to another agent; the child token covers `subtreePath`. */
export function delegateSession(config, session, options) {
  return withToken(config, session, (ctx, token) => plugin().delegate(ctx, token, options));
}

/** Sends the revokes SessionEnd queued, one attempt each; a token left unrevoked expires anyway. */
export async function sendQueuedRevokes(config, requests) {
  const ctx = trustContext(config);
  if (!ctx) return;
  for (const { token, reason } of requests) {
    await plugin()
      .revoke(ctx, token, reason, { cascade: false })
      .catch(() => undefined);
  }
}
