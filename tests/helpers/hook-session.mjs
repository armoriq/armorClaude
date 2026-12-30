import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonSocketPath } from "../../scripts/lib/daemon-socket.mjs";
import { writeLoginProfiles } from "./login-profile.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const hookRouter = path.join(repoRoot, "scripts", "hook-router.mjs");
const daemonScript = path.join(repoRoot, "scripts", "daemon.mjs");
export const API_KEY = "ak_test_hooksession000000000000000000";

export async function waitFor(predicate, ms, what) {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function startBackend(routes = {}) {
  const requests = [];
  const auditRows = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) : null;
      const route = `${req.method} ${req.url}`;
      requests.push({
        route,
        body,
        client: req.headers["x-armoriq-client"],
        monitorAware: req.headers["x-armoriq-monitor-aware"],
        transport: req.headers["x-armoriq-transport"],
      });
      if (route === "POST /v1/audit" && req.headers["x-armoriq-transport"]) {
        auditRows.push(...body.rows);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ written: body.rows.length, failures: [] }));
        return;
      }
      const bare = `${req.method} ${req.url.split("?")[0]}`;
      const handler =
        Object.entries(routes).find(([name]) => name === route)?.[1] ??
        Object.entries(routes).find(([name]) => name === bare)?.[1];
      const answer = handler?.(body, req);
      if (answer === "hang") return;
      const [status, reply] =
        answer ??
        (route.startsWith("GET /v1/policy/bundle")
          ? [200, { orgId: "org-test", agents: [] }]
          : route === "POST /v1/tokens"
            ? csrgToken(randomUUID())
            : [404, {}]);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    auditRows,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

export async function startHookSession(t, backend, extraEnv = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "aq-hook-home-"));
  const dataDir =
    extraEnv.CLAUDE_PLUGIN_DATA ?? (await mkdtemp(path.join(os.tmpdir(), "aq-hook-data-")));
  writeLoginProfiles(home, [{ backend: backend.url, apiKey: API_KEY }]);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_PLUGIN_DATA: dataDir,
    ARMORIQ_ENV: "local",
    ARMORIQ_ORG_MODE: "enforce",
    ARMORIQ_BACKEND_URL: backend.url,
    ARMORIQ_CSRG_URL: backend.url,
    ARMORIQ_PROXY_URL: backend.url,
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
    ...extraEnv,
  };
  const daemon = spawn(process.execPath, [daemonScript], { env, stdio: "ignore", cwd: dataDir });
  const exited = new Promise((resolve) => daemon.once("exit", resolve));
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
    await exited;
    await backend.close();
  });
  await waitFor(() => existsSync(daemonSocketPath(dataDir)), 10_000, "the daemon socket");
  const sessionId = randomUUID();
  const hook = (payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hookRouter], { env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code !== 0) reject(new Error(`${payload.hook_event_name} exited ${code}`));
        else resolve(stdout.trim() ? JSON.parse(stdout) : null);
      });
      child.stdin.end(JSON.stringify({ session_id: sessionId, ...payload }));
    });
  // The daemon's keeper mints after a hook hands it the plan; this waits until the token is in.
  const tokenReady = () =>
    waitFor(
      () => {
        try {
          const file = path.join(dataDir, "runtime.json");
          return Boolean(
            JSON.parse(readFileSync(file, "utf8")).sessions?.[sessionId]?.intentTokenRaw
          );
        } catch {
          return false;
        }
      },
      15_000,
      "the keeper's token"
    );
  return { env, dataDir, sessionId, hook, tokenReady };
}

/** A version 2 plan; each step is [tool, arguments as bindings, mcp]. */
export const boundPlan = (goal, ...steps) => ({
  version: "2",
  goal,
  steps: steps.map(([tool, args = {}, mcp = "claude-code"]) => ({ tool, mcp, arguments: args })),
});

/** CSRG's /v1/trust/reanchor answer: a delta that signs the trigger it was sent. */
export function csrgReanchor(body) {
  const { turn, request_sha256: req } = body.trigger;
  const claims = { change: { class: ["added"] }, trigger: { turn, req } };
  const signed = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return [200, { trustId: randomUUID(), delta: `e30.${signed}.sig`, plan_hash: "h2" }];
}

/** CSRG's /v1/tokens answer for a minted plan, as the daemon's keeper receives it. */
export function csrgToken(planId, jwt = `jwt-${planId}`) {
  return [
    200,
    {
      success: true,
      jwt_token: jwt,
      plan_id: planId,
      plan_hash: "plan-hash",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  ];
}
