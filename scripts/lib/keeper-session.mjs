import { plugin } from "./edge.mjs";
import { compilePolicyForSdkIntent } from "./policy-compiler.mjs";

// A session working on this plan, or refused for it as too large, needs no new mint.
const SETTLED = new Set(["pending", "active", "pending_reanchor", "too_large"]);

/**
 * The keeper record that asks the daemon to mint (or re-anchor) for `plan`, or null when the
 * session's record already works on this plan and nothing forces a new token. A new plan on an
 * active token becomes a re-anchor; after a revoke it starts a new mint. `force` (a policy or key
 * change) mints again for the same plan.
 */
export function keeperRequest(session, plan, { policy, policyHash, force = false } = {}) {
  const planHash = plugin().planHashOf(plan);
  const current = session?.keeper;
  const state = current?.state;
  if (!force && SETTLED.has(state?.kind) && plugin().planHashOf(state.plan) === planHash)
    return null;
  const generation = (current?.generation ?? 0) + 1;
  const lastActivityAt = Date.now();
  if (!force && state?.kind === "active") {
    return {
      generation,
      lastActivityAt,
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
