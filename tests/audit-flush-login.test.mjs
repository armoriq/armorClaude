import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonLogPath } from "../scripts/lib/daemon-log.mjs";
import { waitFor } from "./helpers/hook-session.mjs";
import { tempHome, writeLoginProfiles } from "./helpers/login-profile.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hookRouter = path.join(repoRoot, "scripts", "hook-router.mjs");
const noNetwork = path.join(repoRoot, "tests", "setup", "no-network.mjs");

const A = { apiKey: "ak_test_login_a_000000000000", userId: "user-a" };
const B = { apiKey: "ak_test_login_b_000000000000", userId: "user-b" };

async function startBackend(
  t,
  { refuse = new Set(), defer = new Set(), hold = new Set(), delayMs = 0 } = {}
) {
  const shipped = [];
  const deferred = [];
  const held = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      if (req.url !== "/v1/audit" || !req.headers["x-armoriq-transport"])
        return res.writeHead(404).end("{}");
      const key = req.headers["x-api-key"].split(",")[0].trim();
      if (refuse.has(key)) return res.writeHead(401).end("{}");
      if (hold.has(key)) {
        held.push(key);
        return res.writeHead(429, { "retry-after": "600" }).end("{}");
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const { rows } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      if (defer.has(key)) {
        deferred.push(...rows.map((row) => [key, row]));
        const failures = rows.map((_, index) => ({ index, error: "deferred" }));
        return res.end(JSON.stringify({ written: 0, failures }));
      }
      shipped.push(...rows.map((row) => [key, row]));
      res.end(JSON.stringify({ written: rows.length, failures: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      })
  );
  return { url: `http://127.0.0.1:${server.address().port}`, shipped, deferred, held, refuse };
}

function plugin(t) {
  const home = tempHome();
  const dataDir = tempHome();
  t.after(async () => {
    const pidFile = path.join(dataDir, "daemon.pid");
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, "utf8"));
    process.kill(pid, "SIGTERM");
    await waitFor(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      10_000,
      "the daemon to exit"
    );
  });
  const login = (backend, who) => writeLoginProfiles(home, [{ backend: backend.url, ...who }]);
  const hook = (backend, input) =>
    new Promise((resolve, reject) => {
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        NODE_OPTIONS: `--import ${noNetwork}`,
        CLAUDE_PLUGIN_DATA: dataDir,
        ARMORIQ_ENV: "local",
        ARMORIQ_BACKEND_URL: backend.url,
        ARMORIQ_CSRG_URL: backend.url,
        ARMORIQ_PROXY_URL: backend.url,
      };
      const child = spawn(process.execPath, [hookRouter], {
        env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("error", reject);
      child.on("exit", resolve);
      child.stdin.end(JSON.stringify(input));
    });
  const bash = (backend, sessionId) =>
    hook(backend, {
      session_id: sessionId,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_response: { stdout: "" },
    });
  const stop = (backend, sessionId) =>
    hook(backend, { session_id: sessionId, hook_event_name: "Stop" });
  const end = (backend, sessionId) =>
    hook(backend, {
      session_id: sessionId,
      hook_event_name: "SessionEnd",
      reason: "prompt_input_exit",
    });
  return { dataDir, login, bash, stop, end };
}

const owners = (backend) => backend.shipped.map(([key, row]) => [row.user_id, key]).sort();

test("each audit row ships with the key of the login that wrote it, across a login switch (#361)", async (t) => {
  const backend = await startBackend(t);
  const { login, bash, stop } = plugin(t);

  login(backend, A);
  await bash(backend, "session-a");
  login(backend, B);
  await bash(backend, "session-b");
  await stop(backend, "session-b");

  await waitFor(() => backend.shipped.length === 2, 15_000, "two shipped rows");
  assert.deepEqual(owners(backend), [
    [A.userId, A.apiKey],
    [B.userId, B.apiKey],
  ]);
});

test("a login whose uploads fail neither blocks another login nor loses its own rows (#361)", async (t) => {
  const backend = await startBackend(t, { refuse: new Set([A.apiKey]) });
  const { login, bash, stop } = plugin(t);

  login(backend, A);
  await bash(backend, "session-a");
  login(backend, B);
  await bash(backend, "session-b");
  await stop(backend, "session-b");
  await waitFor(() => backend.shipped.length === 1, 15_000, "B's row");
  assert.deepEqual(owners(backend), [[B.userId, B.apiKey]]);

  backend.refuse.clear();
  await stop(backend, "session-b");
  await waitFor(() => backend.shipped.length === 2, 15_000, "A's row after A recovers");
  assert.deepEqual(owners(backend), [
    [A.userId, A.apiKey],
    [B.userId, B.apiKey],
  ]);
});

// regression: #627
test("a login whose rows conmap defers sends them once per flush and does not block another login", async (t) => {
  const backend = await startBackend(t, { defer: new Set([A.apiKey]) });
  const { login, bash, stop } = plugin(t);

  login(backend, A);
  await bash(backend, "session-a");
  login(backend, B);
  await bash(backend, "session-b");
  await stop(backend, "session-b");
  await waitFor(() => backend.shipped.length === 1, 15_000, "B's row");
  assert.equal(backend.deferred.length, 1, "A's deferred row went once before B shipped");
});

// regression: #627
test("a login conmap holds with Retry-After is not sent again before that time", async (t) => {
  const backend = await startBackend(t, { hold: new Set([A.apiKey]) });
  const { login, bash, stop } = plugin(t);

  login(backend, A);
  await bash(backend, "session-a");
  login(backend, B);
  await bash(backend, "session-b");
  await stop(backend, "session-b");
  await waitFor(() => backend.shipped.length === 1, 15_000, "B's first row");
  await bash(backend, "session-b");
  await stop(backend, "session-b");
  await waitFor(() => backend.shipped.length === 2, 15_000, "B's second row");
  assert.deepEqual(backend.held, [A.apiKey], "A was asked once in two flushes");
});

test("a login first seen while a slow flush runs still ships its rows (#361)", async (t) => {
  const slow = await startBackend(t, { delayMs: 3_000 });
  const fast = await startBackend(t);
  const { login, bash, stop } = plugin(t);

  login(slow, A);
  login(fast, B);
  await bash(slow, "session-slow");
  const slowStop = stop(slow, "session-slow");
  await new Promise((resolve) => setTimeout(resolve, 500));
  await bash(fast, "session-fast");

  await waitFor(() => fast.shipped.length === 1, 15_000, "the fast backend's row");
  await slowStop;
  await waitFor(() => slow.shipped.length === 1, 15_000, "the slow backend's row");
  assert.deepEqual(owners(fast), [[B.userId, B.apiKey]]);
  assert.deepEqual(owners(slow), [[A.userId, A.apiKey]]);
});

test("the old shared WAL is deleted at start with a daemon.log line and never shipped (#361)", async (t) => {
  const backend = await startBackend(t);
  const { dataDir, login, bash, stop } = plugin(t);
  const auditDir = path.join(dataDir, "audit");
  mkdirSync(auditDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(auditDir, "current.jsonl"),
    `${JSON.stringify({ tool: "Untagged", user_id: "user-old", _seq: 1, _enqueuedAt: 1 })}\n`,
    { mode: 0o600 }
  );

  login(backend, A);
  await bash(backend, "session-a");
  await stop(backend, "session-a");

  await waitFor(() => backend.shipped.length === 1, 15_000, "the session's row");
  assert.deepEqual(
    backend.shipped.map(([key, row]) => [row.tool, key]),
    [["Bash", A.apiKey]]
  );
  assert.equal(existsSync(path.join(auditDir, "current.jsonl")), false);
  assert.match(readFileSync(daemonLogPath(dataDir), "utf8"), /deleted audit\/current\.jsonl/);
});

// regression: #521
test("Stop and SessionEnd return before a slow upload lands, and the row still ships", async (t) => {
  const slow = await startBackend(t, { delayMs: 3_000 });
  const { login, bash, stop, end } = plugin(t);

  login(slow, A);
  await bash(slow, "session-exit");
  await stop(slow, "session-exit");
  await end(slow, "session-exit");
  assert.equal(slow.shipped.length, 0);

  await waitFor(() => slow.shipped.length === 1, 15_000, "the row after the slow upload");
  assert.deepEqual(owners(slow), [[A.userId, A.apiKey]]);
});

test("every audit row ships with its own client_row_id, so conmap can drop a repeat", async (t) => {
  const backend = await startBackend(t);
  const { login, bash, stop } = plugin(t);

  login(backend, A);
  await bash(backend, "session-a");
  await bash(backend, "session-a");
  await stop(backend, "session-a");

  await waitFor(() => backend.shipped.length === 2, 15_000, "two shipped rows");
  const ids = backend.shipped.map(([, row]) => row.client_row_id);
  for (const id of ids)
    assert.match(
      String(id),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  assert.notEqual(ids[0], ids[1]);
});
