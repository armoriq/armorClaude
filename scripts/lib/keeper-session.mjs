import path from "node:path";
import { loginTag } from "./audit-wal.mjs";
import { plugin } from "./edge.mjs";
import { appendPrivateFileSync } from "./fs-store.mjs";
import { compilePolicyForSdkIntent } from "./policy-compiler.mjs";

/** The login a hook's keeper record and revoke line belong to, so the daemon serves each with its own key. */
export const keeperLogin = (config) =>
  config?.apiKey ? loginTag(config.backendEndpoint, config.apiKey) : undefined;

/** SessionEnd queues its revoke for the daemon, since the hook is cancelled after about 1.5 s. */
export function queueRevoke(config, token, reason, login = keeperLogin(config)) {
  appendPrivateFileSync(
    path.join(config.dataDir, "revoke-requests.jsonl"),
    `${JSON.stringify({ token, reason, ...(login ? { login } : {}) })}\n`
  );
}

function tokenOf(session) {
  const fromKeeper = session?.keeper?.state?.token;
  if (fromKeeper?.jwtToken) return fromKeeper;
  try {
    const token = JSON.parse(session?.intentTokenRaw ?? "");
    return token?.jwtToken ? token : null;
  } catch {
    return null;
  }
}

export function revokeOtherLoginToken(config, session) {
  const owner = session?.keeper?.login;
  if (!owner || owner === keeperLogin(config)) return false;
  const token = tokenOf(session);
  if (!token || token.expiresAt < Date.now() / 1000) return false;
  queueRevoke(config, token, "armorclaude:login-changed", owner);
  return true;
}

// A session working on this plan, or refused for it as too large, needs no new mint.
const SETTLED = new Set(["pending", "active", "pending_reanchor", "too_large"]);

export function revokedFor(session, plan) {
  const state = session?.keeper?.state;
  if (state?.kind !== "revoked") return false;
  const hash = state.planHash ?? (session.plan && plugin().planHashOf(session.plan));
  return hash === plugin().planHashOf(plan);
}

export function pinRevokedPlan(session) {
  const state = session?.keeper?.state;
  if (state?.kind !== "revoked" || state.planHash || !session.plan) return session?.keeper;
  return { ...session.keeper, state: { ...state, planHash: plugin().planHashOf(session.plan) } };
}

/**
 * The keeper record that asks the daemon to mint (or re-anchor) for `plan`, or null when the
 * session's record already works on this plan and nothing forces a new token. A new plan on an
 * active token becomes a re-anchor; after a revoke it starts a new mint. `force` (a policy or key
 * change) mints again for the same plan.
 */
export function keeperRequest(session, plan, { policy, policyHash, force = false, login } = {}) {
  const planHash = plugin().planHashOf(plan);
  const current = session?.keeper;
  const state = current?.state;
  // A record another login minted is that login's token: never kept, never re-anchored under this key.
  const fresh = force || Boolean(login && current?.login && current.login !== login);
  if (revokedFor(session, plan)) return null;
  if (!fresh && SETTLED.has(state?.kind) && plugin().planHashOf(state.plan) === planHash)
    return null;
  const generation = (current?.generation ?? 0) + 1;
  const lastActivityAt = Date.now();
  const owner = login ? { login } : {};
  if (!fresh && state?.kind === "active") {
    return {
      generation,
      lastActivityAt,
      ...owner,
      state: {
        kind: "pending_reanchor",
        plan,
        ...(state.mint ? { mint: state.mint } : {}),
        token: state.token,
        receivedAt: state.receivedAt,
        validitySeconds: state.validitySeconds,
        attempts: 0,
        nextAttemptAt: 0,
      },
    };
  }
  const mint = policy ? { policy: compilePolicyForSdkIntent(policy, policyHash) } : undefined;
  return {
    generation,
    lastActivityAt,
    ...owner,
    state: {
      kind: "pending",
      plan,
      planHash,
      attempts: 0,
      nextAttemptAt: 0,
      ...(mint ? { mint } : {}),
    },
  };
}
