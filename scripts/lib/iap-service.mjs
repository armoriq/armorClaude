import { buildAuthHeaders, postJson } from "./common.mjs";

export function createIapService(config) {
  const backendEndpoint = config.backendEndpoint || "";
  const timeoutMs = config.timeoutMs || 8000;
  const headers = buildAuthHeaders(config);

  return {
    async createAuditLog(dto) {
      const response = await postJson(`${backendEndpoint}/iap/audit`, dto, headers, timeoutMs);

      if (!response.ok || !response.data) {
        const message = response.text
          ? `IAP audit creation failed: ${response.text}`
          : `IAP audit creation failed with status ${response.status}`;
        throw new Error(message);
      }

      return response.data;
    },

    async createAuditLogBatch(rows) {
      if (!Array.isArray(rows) || rows.length === 0) {
        return { written: 0, failures: [] };
      }
      const response = await postJson(
        `${backendEndpoint}/iap/audit/batch`,
        { rows },
        headers,
        timeoutMs
      );
      if (!response.ok || !response.data) {
        const message = response.text
          ? `IAP audit batch failed: ${response.text}`
          : `IAP audit batch failed with status ${response.status}`;
        throw new Error(message);
      }
      return response.data;
    },
  };
}

// getClient is injected to avoid a circular import with intent.mjs.
export async function reanchorViaSdk({ getClient, config, intentToken, updatedPlan, reason }) {
  if (!intentToken || !updatedPlan) {
    return { ok: false, error: "missing intentToken or updatedPlan" };
  }
  if (!config?.apiKey || !config?.useSdkIntent) {
    return { ok: false, error: "sdk-disabled" };
  }
  try {
    const client = getClient(config);
    if (typeof client?.reanchor !== "function") {
      return { ok: false, error: "client.reanchor not available" };
    }
    const result = await client.reanchor(intentToken, updatedPlan, reason);
    return {
      ok: true,
      trustId: result?.trustId,
      fromHash: result?.delta?.payload?.from_hash,
      toHash: result?.delta?.payload?.to_hash,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
      status: err?.response?.status,
      body: err?.response?.data,
    };
  }
}

export async function revokeViaSdk({
  getClient,
  config,
  intentToken,
  planId,
  tokenId,
  reason,
  cascade,
}) {
  if (!config?.apiKey || !config?.useSdkIntent) {
    return { ok: false, error: "sdk-disabled" };
  }
  try {
    const client = getClient(config);
    if (typeof client?.revoke !== "function") {
      return { ok: false, error: "client.revoke not available" };
    }
    const token = intentToken ?? {
      tokenId: tokenId,
      token_id: tokenId,
      planHash: undefined,
      signature: tokenId || planId || "unknown",
      issuedAt: 0,
      expiresAt: 0,
      policy: {},
      compositeIdentity: "",
      stepProofs: [],
      totalSteps: 0,
      rawToken: { token: { token_id: tokenId, planId } },
    };
    const result = await client.revoke(token, reason || "armorclaude", {
      cascade: !!cascade,
      planId,
    });
    return {
      ok: true,
      trustId: result?.trustId,
      cascadedRevocations: result?.cascadedRevocations,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function delegateSubtreeViaSdk({ getClient, config, intentToken, opts }) {
  if (!intentToken || !opts?.delegatePublicKey || !opts?.subtreePath) {
    return { ok: false, error: "missing intentToken / delegatePublicKey / subtreePath" };
  }
  if (!config?.apiKey || !config?.useSdkIntent) {
    return { ok: false, error: "sdk-disabled" };
  }
  try {
    const client = getClient(config);
    if (typeof client?.delegateSubtree !== "function") {
      return { ok: false, error: "client.delegateSubtree not available" };
    }
    const result = await client.delegateSubtree(intentToken, opts);
    return {
      ok: true,
      trustId: result?.trustId,
      delegationId: result?.delegationId,
      inclusionProof: result?.inclusionProof,
      subtreeRoot: result?.subtreeRoot,
      delegatedToken: result?.delegatedToken,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
