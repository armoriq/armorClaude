import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { edgeFor, plugin } from "../scripts/lib/edge.mjs";

const require = createRequire(import.meta.url);
const { startStandIn } = require("@armoriq/sdk-next/plugin/testing");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const configFor = (url, apiKey) => ({
  backendEndpoint: url,
  proxyEndpoint: url,
  csrgEndpoint: url,
  apiKey,
  client: { product: "armorclaude-dev", version: "0.2.25" },
});

// regression: #555
test("a hook's edge reaches ArmorIQ through the SDK with the key, client and monitor header", async () => {
  const standIn = await startStandIn();
  try {
    const edge = edgeFor(configFor(standIn.url, "ak_test_sdknextedge000000"), {
      inProcessHook: true,
    });
    assert.equal(edge.kind, "ready");
    assert.equal(
      edgeFor(configFor(standIn.url, "ak_test_sdknextedge000000"), { inProcessHook: true }),
      edge
    );

    await edge.request(plugin().ROUTES.policyBundle, "hook", { query: { agent: "armorclaude" } });

    assert.equal(standIn.requests.length, 1);
    const { route, headers } = standIn.requests[0];
    assert.equal(route, "policyBundle");
    assert.equal(headers["x-api-key"], "ak_test_sdknextedge000000");
    assert.equal(headers["x-armoriq-client"], "armorclaude-dev/0.2.25");
    assert.equal(headers["x-armoriq-monitor-aware"], "1");
    assert.match(headers["x-armoriq-transport"], /^sdk\//);
    assert.throws(() => edge.request(plugin().ROUTES.usageBatch, "background", { body: {} }));
  } finally {
    await standIn.close();
  }
});

test("a signed-out config has a signed-out edge", () => {
  assert.equal(
    edgeFor(configFor("http://127.0.0.1:9", ""), { inProcessHook: true }).kind,
    "signed_out"
  );
});

test("loading the edge loads no OpenTelemetry", () => {
  const script = [
    'import { edgeFor } from "./scripts/lib/edge.mjs";',
    'import { createRequire } from "node:module";',
    'edgeFor({ backendEndpoint: "http://127.0.0.1:9", proxyEndpoint: "http://127.0.0.1:9", csrgEndpoint: "http://127.0.0.1:9", apiKey: "ak_test_x", client: { product: "armorclaude", version: "1.0.0" } }, { inProcessHook: true });',
    "const loaded = Object.keys(createRequire(import.meta.url).cache);",
    'process.stdout.write(String(loaded.filter((f) => f.includes("@opentelemetry")).length));',
  ].join("\n");
  const count = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(count, "0");
});
