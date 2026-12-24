import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { handleArmorPolicyCommand } from "../scripts/lib/armor-policy-commands.mjs";
import { loadPolicyState, savePolicyState } from "../scripts/lib/policy.mjs";
import { loadConfig } from "../scripts/lib/config.mjs";
import { loadConfigWithLogins } from "./helpers/login-profile.mjs";

function buildConfig(tmpDir, overrides = {}) {
  return {
    mode: "enforce",
    dataDir: tmpDir,
    policyFile: path.join(tmpDir, "policy.json"),
    runtimeFile: path.join(tmpDir, "runtime.json"),
    backendEndpoint: "http://127.0.0.1:3000",
    csrgEndpoint: "http://127.0.0.1:8080",
    apiKey: "",
    useSdkIntent: false,
    intentEndpoint: "",
    validitySeconds: 60,
    timeoutMs: 2000,
    maxRetries: 1,
    verifySsl: true,
    llmId: "claude-code",
    mcpName: "claude-code",
    userId: "test-user",
    agentId: "test-agent",
    contextId: "default",
    intentRequired: false,
    auditEnabled: false,
    planningEnabled: false,
    mcpDenyByDefault: true,
    enforcementEngine: "local",
    opaPdpUrl: "",
    opaCacheTtlMs: 10000,
    opaTimeoutMs: 3000,
    opaCircuitBreakerThreshold: 15,
    opaCircuitResetMs: 10000,
    debug: false,
    sanitize: {
      maxChars: 2000,
      maxDepth: 4,
      maxKeys: 50,
      maxItems: 50,
    },
    ...overrides,
  };
}

async function seedPolicy(config, rules = []) {
  await savePolicyState(config.policyFile, {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: "test",
    policy: { rules },
    history: [],
  });
}

function startMockCsrg(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

for (const [plugin, env, backend, csrg] of [
  ["armorclaude", "production", "https://api.armoriq.ai", "https://iap.armoriq.ai"],
  [
    "armorclaude-dev",
    "staging",
    "https://staging-api.armoriq.ai",
    "https://iap-staging.armoriq.ai",
  ],
]) {
  test(`loadConfig: the ${plugin} plugin defaults to ${env} endpoints`, () => {
    const dataDir = path.join(os.tmpdir(), `${plugin}-armoriq`);
    const config = loadConfig({ CLAUDE_PLUGIN_DATA: dataDir });
    assert.equal(config.armoriqEnv, env);
    assert.equal(config.backendEndpoint, backend);
    assert.equal(config.csrgEndpoint, csrg);
  });
}

test("loadConfig: ARMORIQ_ENV=staging uses only staging endpoints", () => {
  const config = loadConfig({
    ARMORIQ_ENV: "staging",
    ARMORIQ_BACKEND_URL: "https://example.invalid",
    ARMORIQ_CSRG_URL: "https://example.invalid",
  });
  assert.equal(config.armoriqEnv, "staging");
  assert.equal(config.backendEndpoint, "https://staging-api.armoriq.ai");
  assert.equal(config.csrgEndpoint, "https://iap-staging.armoriq.ai");
});

test("loadConfig: ARMORIQ_ENV=production uses production endpoints", () => {
  const config = loadConfig({ ARMORIQ_ENV: "production" });
  assert.equal(config.armoriqEnv, "production");
  assert.equal(config.backendEndpoint, "https://api.armoriq.ai");
  assert.equal(config.csrgEndpoint, "https://iap.armoriq.ai");
});

test("loadConfig: ARMORIQ_ENV=development allows local endpoint overrides", () => {
  const config = loadConfig({
    ARMORIQ_ENV: "development",
    ARMORIQ_BACKEND_URL: "http://127.0.0.1:3000",
    ARMORIQ_CSRG_URL: "http://127.0.0.1:8080",
  });
  assert.equal(config.armoriqEnv, "local");
  assert.equal(config.backendEndpoint, "http://127.0.0.1:3000");
  assert.equal(config.csrgEndpoint, "http://127.0.0.1:8080");
});

test("confirm pushes to backend in OPA mode", async () => {
  let syncCalled = false;
  const { server, url } = await startMockCsrg((req, res) => {
    if (req.url?.includes("/v1/policy/profiles/")) syncCalled = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "crypto-test-"));
    const config = buildConfig(tmp, {
      enforcementEngine: "opa",
      apiKey: "test-key",
      backendEndpoint: url,
      proxyEndpoint: url,
    });
    await seedPolicy(config);

    await handleArmorPolicyCommand("/armor policy add deny Bash", config);
    await handleArmorPolicyCommand("/armor policy confirm", config);
    for (let i = 0; i < 50 && !syncCalled; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(syncCalled, "Backend should have been called for OPA sync");
  } finally {
    server.close();
  }
});

// regression: #562
test("a signed-in policy confirm changes the policy and sends nothing to CSRG", async (t) => {
  const csrgRequests = [];
  const csrg = await startMockCsrg((req, res) => {
    csrgRequests.push(`${req.method} ${req.url}`);
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "down" }));
  });
  const backend = await startMockCsrg((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  t.after(() => {
    csrg.server.close();
    backend.server.close();
  });
  const config = loadConfigWithLogins(
    [{ backend: backend.url, apiKey: "ak_test_explicit0000000000000" }],
    { ARMORIQ_ENV: "development", ARMORIQ_BACKEND_URL: backend.url, ARMORIQ_CSRG_URL: csrg.url }
  );
  assert.equal(config.csrgEndpoint, csrg.url);
  const before = await loadPolicyState(config.policyFile);

  await handleArmorPolicyCommand("/armor policy add deny Bash", config);
  const out = await handleArmorPolicyCommand("/armor policy confirm", config);

  assert.match(out, /Policy updated to v/);
  assert.equal((await loadPolicyState(config.policyFile)).version, before.version + 1);
  assert.deepEqual(csrgRequests, []);
});
