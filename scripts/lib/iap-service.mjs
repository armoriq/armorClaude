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

const NO_PLAN_TOKEN =
  "this session holds no signed intent token for the plan, so ArmorIQ cannot change it; register a new plan";

function planToken(intentToken) {
  const token = intentToken?.rawToken?.token;
  return typeof token?.signature === "string" && token.signature ? token : null;
}

export async function reanchorViaSdk({ config, intentToken, updatedPlan, reason }) {
  if (!intentToken || !updatedPlan) {
    return { ok: false, error: "missing intentToken or updatedPlan" };
  }
  if (!config?.apiKey || !config?.useSdkIntent) {
    return { ok: false, error: "sdk-disabled" };
  }
  const token = planToken(intentToken);
  if (!token) {
    return { ok: false, error: NO_PLAN_TOKEN };
  }
  try {
    const response = await postJson(
      `${config.backendEndpoint}/iap/trust/reanchor`,
      { token, newPlan: updatedPlan, reason, planId: intentToken.planId },
      buildAuthHeaders(config),
      config.timeoutMs
    );
    if (!response.ok) {
      return {
        ok: false,
        error: response.data?.message || response.text || `HTTP ${response.status}`,
        status: response.status,
        body: response.data,
      };
    }
    return {
      ok: true,
      trustId: response.data?.trustId,
      fromHash: response.data?.delta?.payload?.from_hash,
      toHash: response.data?.delta?.payload?.to_hash,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function revokeViaSdk({ getClient, config, intentToken, reason, cascade }) {
  if (!config?.apiKey || !config?.useSdkIntent) {
    return { ok: false, error: "sdk-disabled" };
  }
  if (!planToken(intentToken)) {
    return { ok: false, error: NO_PLAN_TOKEN };
  }
  try {
    const client = getClient(config);
    if (typeof client?.revoke !== "function") {
      return { ok: false, error: "client.revoke not available" };
    }
    const result = await client.revoke(intentToken, reason || "armorclaude", {
      cascade: !!cascade,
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
