import { readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { edgeFor, plugin } from "./edge.mjs";
import { appendPrivateFileSync } from "./fs-store.mjs";
import { keeperLogin, turnTrigger } from "./keeper-session.mjs";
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

export async function revokeSession(config, sessionId, session, { reason, cascade }) {
  const result = await withToken(config, session, (ctx, token) =>
    plugin().revoke(ctx, token, reason, { cascade })
  );
  if (result.ok) {
    await setKeeperState(config, sessionId, (state) => {
      const plan = state?.plan ?? session?.plan;
      return {
        kind: "revoked",
        at: Date.now(),
        ...(plan ? { planHash: plugin().planHashOf(plan) } : {}),
      };
    });
  }
  return result;
}

/** Ties the session's token to `plan` at CSRG; later checks run against the new plan. */
export async function reanchorSession(config, sessionId, session, plan, reason) {
  const trigger = turnTrigger(session);
  const result = await withToken(config, session, (ctx, token) =>
    plugin().reanchor(ctx, token, plan, reason, trigger)
  );
  if (result.ok) {
    await setKeeperState(config, sessionId, (state) =>
      state.kind === "active" || state.kind === "pending_reanchor"
        ? {
            kind: "active",
            plan,
            mint: { trigger: result.trigger },
            token: { ...state.token, plan, trigger: result.trigger },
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

const REVOKES = "revoke-requests.jsonl";

function readRevokes(file) {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/**
 * Sends the queued revokes that belong to this login, with its key. The queue is claimed by a
 * rename and deleted only after its lines were sent, so a daemon that dies mid-send leaves the
 * claim for the next tick. Another login's lines go back on the queue for that login's tick; a
 * line whose token has expired is dropped, since there is nothing left to revoke.
 */
export async function sendQueuedRevokesFor(config) {
  const login = keeperLogin(config);
  const file = path.join(config.dataDir, REVOKES);
  try {
    renameSync(file, `${file}.taken-${process.pid}-${Date.now()}`);
  } catch {
    // Nothing queued since the last tick.
  }
  let claims = [];
  try {
    claims = readdirSync(config.dataDir).filter((name) => name.startsWith(`${REVOKES}.taken-`));
  } catch {
    return;
  }
  const now = Date.now() / 1000;
  for (const name of claims) {
    const claim = path.join(config.dataDir, name);
    const lines = readRevokes(claim).filter((r) => !(r.token?.expiresAt < now));
    const ours = lines.filter((r) => !r.login || r.login === login);
    const others = lines.filter((r) => r.login && r.login !== login);
    await sendQueuedRevokes(config, ours).catch(() => undefined);
    if (others.length)
      appendPrivateFileSync(file, others.map((r) => `${JSON.stringify(r)}\n`).join(""));
    rmSync(claim, { force: true });
  }
}
