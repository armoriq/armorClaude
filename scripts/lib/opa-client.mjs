let consecutiveFailures = 0;
let circuitOpenUntil = 0;

export function resetOpaClientState() {
  consecutiveFailures = 0;
  circuitOpenUntil = 0;
}

export async function evaluateOpa(config, opaInput) {
  const pdpUrl = config.opaPdpUrl;
  if (!pdpUrl) {
    return { allowed: false, reason: "OPA PDP URL not configured" };
  }

  const threshold = config.opaCircuitBreakerThreshold || 15;
  const resetMs = config.opaCircuitResetMs || 10000;
  const timeoutMs = config.opaTimeoutMs || 3000;

  if (Date.now() < circuitOpenUntil) {
    return { allowed: false, reason: "OPA circuit breaker open — fail-closed" };
  }

  const url = `${pdpUrl.replace(/\/+$/, "")}/v1/data/armoriq/authz/decision`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: opaInput }),
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    const result = data?.result;

    consecutiveFailures = 0;

    if (!result || typeof result !== "object") {
      return { allowed: false, reason: "OPA returned empty result — fail-closed" };
    }

    const decisionText = typeof result.decision === "string" ? result.decision.toLowerCase() : "";
    const requiresApproval =
      result.ask === true ||
      result.hold === true ||
      result.require_approval === true ||
      ["ask", "hold", "require_approval", "require-approval"].includes(decisionText);
    const matchedPolicy = result.matched_policy || null;
    return {
      allowed: requiresApproval ? false : result.allow === true,
      reason: requiresApproval
        ? result.reason || "OPA policy requires approval"
        : result.allow
          ? "opa_allow"
          : result.reason || "opa_deny",
      matchedPolicy,
      matchedRule: requiresApproval
        ? { id: matchedPolicy || "opa-require-approval", effect: "require_approval" }
        : null,
    };
  } catch (err) {
    consecutiveFailures++;
    if (consecutiveFailures >= threshold) {
      circuitOpenUntil = Date.now() + resetMs;
    }
    return { allowed: false, reason: `OPA unreachable — fail-closed (${err?.message || err})` };
  } finally {
    clearTimeout(timer);
  }
}
