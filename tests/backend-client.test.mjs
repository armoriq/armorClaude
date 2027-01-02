import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { pushProfile, pullProfiles, syncPolicy } from "../scripts/lib/backend-client.mjs";
import { handleArmorPolicyCommand } from "../scripts/lib/armor-policy-commands.mjs";
import { savePolicyState } from "../scripts/lib/policy.mjs";
import { saveProfile, loadProfile } from "../scripts/lib/policy-profiles.mjs";
import { plugin } from "../scripts/lib/edge.mjs";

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

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

test("pushProfile returns error when no apiKey", async () => {
  const result = await pushProfile({ apiKey: "", backendEndpoint: "http://x" }, {});
  assert.equal(result.ok, false);
});

test("pullProfiles returns error when no apiKey", async () => {
  const result = await pullProfiles({ apiKey: "", backendEndpoint: "http://x" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.profiles, []);
});

test("syncPolicy returns error when no apiKey", async () => {
  const result = await syncPolicy({ apiKey: "", backendEndpoint: "http://x" }, {});
  assert.equal(result.ok, false);
});

test("pullProfiles reads the active org policy", async () => {
  const { server, url } = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version: 2, policy: { rules: [] } }));
  });
  try {
    const result = await pullProfiles({
      apiKey: "test-key",
      backendEndpoint: url,
      proxyEndpoint: url,
      timeoutMs: 5000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.profiles.length, 1);
    assert.equal(result.profiles[0].profile.name, "active");
  } finally {
    server.close();
  }
});

test("syncPolicy stages a draft then a proposal", async () => {
  const hits = [];
  const { server, url } = await startMockServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  try {
    const result = await syncPolicy(
      {
        apiKey: "test-key",
        backendEndpoint: url,
        proxyEndpoint: url,
        timeoutMs: 5000,
        orgId: "org-1",
      },
      {
        version: 3,
        policy: { rules: [{ id: "p1", action: "deny", tool: "Bash" }] },
        updatedAt: "2026-05-26",
      }
    );
    assert.equal(result.ok, true);
    assert.equal(hits.length, 2);
    assert.equal(hits[0].method, "PUT");
    assert.ok(hits[0].path.endsWith("/v1/policy/profiles/draft"));
    assert.deepEqual(hits[0].body.policy, {
      rules: [{ id: "p1", action: "deny", tool: "Bash" }],
    });
    assert.equal(hits[1].method, "POST");
    assert.ok(hits[1].path.endsWith("/v1/policy/profiles/propose"));
  } finally {
    server.close();
  }
});

test("/armor policy sync without apiKey returns error", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
  const config = buildConfig(tmp);
  await seedPolicy(config, [{ id: "p1", action: "allow", tool: "*" }]);
  const out = await handleArmorPolicyCommand("/armor policy sync", config);
  assert.ok(out.includes(" login --product armorclaude"));
});

test("/armor policy profile push without apiKey returns error", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
  const config = buildConfig(tmp);
  const out = await handleArmorPolicyCommand("/armor policy profile push my-profile", config);
  assert.ok(out.includes(" login --product armorclaude"));
});

test("/armor policy profile pull without apiKey returns error", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
  const config = buildConfig(tmp);
  const out = await handleArmorPolicyCommand("/armor policy profile pull", config);
  assert.ok(out.includes(" login --product armorclaude"));
});

test("/armor policy profile push with apiKey sends to backend", async () => {
  let received = false;
  const { server, url } = await startMockServer((req, res) => {
    received = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
    const config = buildConfig(tmp, {
      apiKey: "test-key",
      backendEndpoint: url,
      proxyEndpoint: url,
    });
    await saveProfile(config, "my-profile", "test", [{ id: "p1", action: "allow", tool: "*" }]);
    const out = await handleArmorPolicyCommand("/armor policy profile push my-profile", config);
    assert.ok(received, "Backend should have received the request");
    assert.equal(
      out,
      'Profile "my-profile" sent to your workspace as a pending proposal. It does not apply to teammates or other machines, and it does not appear on the Policies page of the Tools console.'
    );
  } finally {
    server.close();
  }
});

test("/armor policy profile pull with apiKey saves profiles locally", async () => {
  const { server, url } = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        version: 1,
        policy: { rules: [{ id: "o1", action: "deny", tool: "Bash" }] },
      })
    );
  });
  try {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
    const config = buildConfig(tmp, {
      apiKey: "test-key",
      backendEndpoint: url,
      proxyEndpoint: url,
    });
    const out = await handleArmorPolicyCommand("/armor policy profile pull", config);
    assert.ok(out.includes("Pulled 1"));
    const local = await loadProfile(config, "active");
    assert.ok(local);
    assert.equal(local.policy.rules, undefined);
    assert.equal(local.rules, undefined);
    assert.equal(local.policy.statements[0].id, "o1");
  } finally {
    server.close();
  }
});

test("/armor policy sync with apiKey sends to backend", async () => {
  let received = false;
  const { server, url } = await startMockServer((req, res) => {
    received = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
    const config = buildConfig(tmp, {
      apiKey: "test-key",
      backendEndpoint: url,
      proxyEndpoint: url,
    });
    await seedPolicy(config, [{ id: "p1", action: "deny", tool: "Bash" }]);
    const out = await handleArmorPolicyCommand("/armor policy sync", config);
    assert.ok(received);
    assert.equal(
      out,
      "Policy v1 sent to your workspace as a pending proposal. It is enforced on this machine only. It does not apply to teammates or other machines, and it does not appear on the Policies page of the Tools console."
    );
  } finally {
    server.close();
  }
});

async function withAgentPolicyRoute(run) {
  const { ROUTES } = plugin();
  ROUTES.policyAgentWrite = { edge: "login", method: "PUT", path: "/policies/agent-policy" };
  try {
    await run();
  } finally {
    delete ROUTES.policyAgentWrite;
  }
}

async function syncConfig(url) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "backend-test-"));
  const config = buildConfig(tmp, { apiKey: "test-key", backendEndpoint: url, proxyEndpoint: url });
  await seedPolicy(config, [{ id: "p1", action: "deny", tool: "Bash" }]);
  return config;
}

test("/armor policy sync saves the v2 agent policy and a repeat sync changes nothing", async () => {
  const hits = [];
  let stored = null;
  const { server, url } = await startMockServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      const { yaml } = JSON.parse(body);
      const changed = yaml !== stored;
      stored = yaml;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ policyId: "p-1", name: "armorclaude-sync", status: "shadow", changed })
      );
    });
  });
  try {
    await withAgentPolicyRoute(async () => {
      const config = await syncConfig(url);
      const first = await handleArmorPolicyCommand("/armor policy sync", config);
      const second = await handleArmorPolicyCommand("/armor policy sync", config);
      assert.equal(
        first,
        "Policy v1 saved as 'armorclaude-sync' on the claude-code agent. Find it in the Tools console under Policies. It is Watching: a workspace admin turns it to Enforcing there."
      );
      assert.equal(
        second,
        "Policy v1 already matches 'armorclaude-sync' on the claude-code agent, so nothing changed. Find it in the Tools console under Policies. It is Watching: a workspace admin turns it to Enforcing there."
      );
    });
    assert.deepEqual(hits, ["PUT /policies/agent-policy", "PUT /policies/agent-policy"]);
    assert.equal(
      stored,
      [
        "apiVersion: armor.io/v2",
        "kind: Policy",
        "metadata:",
        "  name: armorclaude-sync",
        "target:",
        "  agent: claude-code",
        "spec:",
        "  tools:",
        "    default: allow",
        "    rules:",
        "      Bash: block",
        "  expiresAt: never",
        "",
      ].join("\n")
    );
  } finally {
    server.close();
  }
});

test("/armor policy sync falls back to a proposal when the key may not write policies", async () => {
  const hits = [];
  const { server, url } = await startMockServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      const refused = req.url === "/policies/agent-policy";
      res.writeHead(refused ? 403 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(refused ? { reason: "policies:full required" } : { ok: true }));
    });
  });
  try {
    await withAgentPolicyRoute(async () => {
      const out = await handleArmorPolicyCommand("/armor policy sync", await syncConfig(url));
      assert.equal(
        out,
        "Policy v1 sent to your workspace as a pending proposal. It is enforced on this machine only. It does not apply to teammates or other machines, and it does not appear on the Policies page of the Tools console."
      );
    });
    assert.deepEqual(hits, [
      "PUT /policies/agent-policy",
      "PUT /v1/policy/profiles/draft",
      "POST /v1/policy/profiles/propose",
    ]);
  } finally {
    server.close();
  }
});

test("/armor policy sync tells a role without policy rights that nothing was saved", async () => {
  const hits = [];
  const { server, url } = await startMockServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ reason: "Missing required permission: policies:full" }));
    });
  });
  try {
    await withAgentPolicyRoute(async () => {
      const out = await handleArmorPolicyCommand("/armor policy sync", await syncConfig(url));
      assert.equal(
        out,
        "Your role in this workspace cannot change its policies, so nothing was saved there. The rule is enforced on this machine only. Ask a workspace admin to add it under Policies in the Tools console."
      );
    });
    assert.deepEqual(hits, ["PUT /policies/agent-policy", "PUT /v1/policy/profiles/draft"]);
  } finally {
    server.close();
  }
});
