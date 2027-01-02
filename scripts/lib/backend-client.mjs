import { noteOutcome } from "./backend-posture.mjs";

function hasBackend(config) {
  return Boolean(config.apiKey && config.backendEndpoint);
}

// Profile calls go through the SDK edge to the proxy's /v1/policy/profiles/*; `budget` is "hook"
// inside a hook and "command" for an /armor command.
async function profileRequest(config, route, budget, body) {
  const { edgeFor, plugin } = await import("./edge.mjs");
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") return { ok: false, reason: "not signed in to ArmorIQ" };
  try {
    const res = await edge.request(plugin().ROUTES[route], budget, {
      ...(body === undefined ? {} : { body }),
      passRefusals: true,
    });
    noteOutcome(config, res);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.data };
  } catch (err) {
    noteOutcome(config, err);
    const unreached = err?.name === "EdgeUnavailableError";
    return { ok: false, unreached, reason: String(err?.message || err) };
  }
}

export async function proposePolicy(config, policy, reason) {
  if (!hasBackend(config)) return { ok: false, reason: "no backend configured" };
  if (!policy) return { ok: false, reason: "no policy to propose" };
  const draft = await profileRequest(config, "profilesDraft", "command", {
    policy,
    orgId: config.orgId || undefined,
  });
  if (!draft.ok) {
    return {
      ok: false,
      status: draft.status,
      reason: draft.reason ?? `draft failed: HTTP ${draft.status}`,
    };
  }
  const proposal = await profileRequest(config, "profilesPropose", "command", {
    reason: reason || "Updated via /armor (terminal)",
    orgId: config.orgId || undefined,
  });
  if (!proposal.ok) {
    return {
      ok: false,
      status: proposal.status,
      reason: proposal.reason ?? `propose failed: HTTP ${proposal.status}`,
    };
  }
  return { ok: true, status: proposal.status, data: proposal.data };
}

export async function pushProfile(config, profile) {
  return proposePolicy(
    config,
    profile?.policy,
    `Profile "${profile?.profile?.name || "unnamed"}" proposed via /armor`
  );
}

export async function syncPolicy(config, policyState) {
  return proposePolicy(config, policyState?.policy, "Policy synced via /armor (terminal)");
}

export async function pullProfiles(config, budget = "command") {
  if (!hasBackend(config)) return { ok: false, reason: "no backend configured", profiles: [] };
  const res = await profileRequest(config, "profilesActive", budget);
  if (!res.ok) return { ...res, profiles: [] };
  const policy = res.data?.policy;
  const profiles = policy
    ? [{ profile: { name: "active", description: "Active org policy" }, policy }]
    : [];
  return {
    ok: true,
    status: res.status,
    profiles,
    mode: res.data?.enforcementMode,
    notices: res.data?.monitorNotices,
  };
}

// The usage scripts run detached, so their account calls use the background budget.
async function accountRequest(config, route, opts) {
  const { edgeFor, plugin } = await import("./edge.mjs");
  const edge = edgeFor(config, { inProcessHook: false });
  if (edge.kind !== "ready") return { ok: false, reason: "not signed in to ArmorIQ" };
  try {
    const res = await edge.request(plugin().ROUTES[route], "background", opts);
    noteOutcome(config, res);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.data };
  } catch (err) {
    noteOutcome(config, err);
    return { ok: false, reason: String(err?.message || err) };
  }
}

export async function keyOwner(config) {
  if (!hasBackend(config)) return { ok: false, reason: "no backend configured" };
  const res = await accountRequest(config, "accountKey", { body: {} });
  if (!res.ok)
    return { ok: false, reason: res.reason ?? `account key check returned ${res.status}` };
  const userId = res.data?.userId;
  if (typeof userId !== "string" || !userId)
    return { ok: false, reason: "account key check returned no userId" };
  return { ok: true, userId };
}

export async function pendingHistorySync(config, deviceId) {
  if (!hasBackend(config)) return { ok: false, reason: "no backend configured" };
  const res = await accountRequest(config, "accountDeviceHistory", { query: { deviceId } });
  if (!res.ok) return { ok: false, reason: res.reason ?? `device history returned ${res.status}` };
  return {
    ok: true,
    requestedAt: typeof res.data?.requestedAt === "string" ? res.data.requestedAt : null,
    requestId: typeof res.data?.requestId === "string" ? res.data.requestId : null,
  };
}
