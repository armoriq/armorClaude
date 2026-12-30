import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loginTag } from "./audit-wal.mjs";
import { plugin } from "./edge.mjs";
import { appendPrivateFileSync } from "./fs-store.mjs";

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
  return state?.kind === "revoked" && state.planHash === plugin().planHashOf(plan);
}

/**
 * The keeper record that asks the daemon to mint (or re-anchor) for `plan`, or null when the
 * session's record already works on this plan for this trigger, or ArmorIQ refused the plan, and
 * nothing forces a new token. A new plan or trigger on a live token becomes a re-anchor; after a
 * revoke it starts a new mint. `force` (a policy or key change) mints again for the same plan.
 */
export function keeperRequest(session, plan, { trigger, force = false, login } = {}) {
  const planHash = plugin().planHashOf(plan);
  const current = session?.keeper;
  const state = current?.state;
  // A record another login minted is that login's token: never kept, never re-anchored under this key.
  const otherLogin = Boolean(login && current?.login && current.login !== login);
  const fresh = force || otherLogin;
  if (revokedFor(session, plan)) return null;
  const refused = state?.kind === "too_large" || state?.kind === "plan_refused";
  if (
    !fresh &&
    (refused || (SETTLED.has(state?.kind) && isDeepStrictEqual(state.mint?.trigger, trigger))) &&
    plugin().planHashOf(state.plan) === planHash
  )
    return null;
  const mint = trigger ? { trigger } : undefined;
  const record = {
    generation: (current?.generation ?? 0) + 1,
    lastActivityAt: Date.now(),
    ...(login ? { login } : {}),
  };
  // The rest of the record stays: the mints of the last hour count, and a call already held keeps the
  // approval it was filed under. That approval names the token, so it ends with a revoke.
  const { holdMemo, ...kept } = otherLogin ? {} : (current ?? {});
  const same = { ...kept, ...(state?.kind !== "revoked" && holdMemo && { holdMemo }), ...record };
  if (!fresh && (state?.kind === "active" || state?.kind === "pending_reanchor")) {
    const next = plugin().toPendingReanchor({ ...state, ...(mint && { mint }) }, plan);
    // The policy check on the token is the replaced plan's.
    const samePlan = plugin().planHashOf(state.plan) === planHash;
    const token = samePlan ? next.token : { ...next.token, planCheck: undefined };
    return { ...same, state: { ...next, token } };
  }
  return {
    ...same,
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

/** Where and why ArmorIQ refused to sign `plan`, or null. */
export function refusalFor(session, plan) {
  const state = session?.keeper?.state;
  if (state?.kind !== "plan_refused" || !plan) return null;
  if (state.planHash !== plugin().planHashOf(plan)) return null;
  return [state.path, state.message].filter(Boolean).join(": ");
}

/** The user's message this turn, hashed, for a plan made in it. */
export const turnTrigger = (session) =>
  plugin().messageTrigger({ userMessage: session?.lastPrompt, turn: session?.turn });
